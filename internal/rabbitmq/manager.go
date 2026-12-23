// Package rabbitmq поддерживает соединение с брокером и автоматически
// переподключается после обрыва.
//
// Прежняя схема (amqp.Dial один раз при старте) приводила к тому, что после
// сетевого сбоя или перезапуска брокера основной сервер навсегда оставался
// с мёртвым каналом: /api/system/stats падал в 500 (виджет очереди на дашборде
// показывал прочерк), а публикация новых задач — в 500, и помогал только
// перезапуск процесса. Manager переподключается лениво (при первом обращении
// к мёртвому каналу), поэтому сервер переживает любой простой брокера.
package rabbitmq

import (
	"fmt"
	"strings"
	"sync"
	"time"

	"3dmtzinversionservice/pkg/logging"

	amqp "github.com/rabbitmq/amqp091-go"
)

// reconnectPauses — ограниченный набор попыток переподключения внутри одного
// вызова Channel(): HTTP-обработчики не должны висеть долго. Полноценный
// повтор происходит при следующем обращении.
var reconnectPauses = []time.Duration{0, 500 * time.Millisecond}

// dialTimeout ограничивает TCP-подключение и AMQP handshake. Без него
// недоступный брокер мог держать запросы /api/system/stats до 30 секунд.
const dialTimeout = 3 * time.Second

// Имена очередей (единый источник для сервера и потребителей).
const (
	// QueueCalculation — очередь инверсии (существующий потребитель MTZ_MSQ).
	QueueCalculation = "calculation_tasks"
	// QueuePhoenixConversion — очередь конвертации сырых данных Phoenix
	// (временные ряды → Profiles.dat); потребитель — MTZ_Phoenix.
	QueuePhoenixConversion = "phoenix_conversion_tasks"
)

// Manager — потокобезопасный провайдер соединения с RabbitMQ.
// Channel() всегда возвращает живой канал: если прежнее соединение закрыто,
// оно пересоздаётся (вместе с декларированием всех очередей).
type Manager struct {
	url    string
	queues []string
	logger *logging.Logger

	opMu sync.Mutex // сериализует RPC/публикацию на общем канале
	mu   sync.Mutex
	conn *amqp.Connection
	ch   *amqp.Channel
}

// NewManager создаёт менеджер. Соединение устанавливается лениво —
// при первом вызове Channel(), поэтому старт сервера не зависит от брокера.
func NewManager(url, queueName string, logger *logging.Logger) *Manager {
	return &Manager{url: normalizeURL(url), queues: []string{queueName}, logger: logger}
}

// normalizeURL убирает пробелы/переводы строк и внешние кавычки.
// GitHub Secrets часто заполняют строкой из .env вместе с кавычками
// (RABBITMQ_URL="amqp://..."). В Docker они попадают в значение буквально,
// и amqp.Dial получает уже некорректный URL вида "\"amqp://...\"".
func normalizeURL(raw string) string {
	v := strings.NewReplacer("\r", "", "\n", "").Replace(raw)
	v = strings.TrimSpace(v)
	if len(v) >= 2 {
		first, last := v[0], v[len(v)-1]
		if (first == '"' && last == '"') || (first == '\'' && last == '\'') {
			v = strings.TrimSpace(v[1 : len(v)-1])
		}
	}
	return v
}

// AddQueue добавляет очередь к списку декларируемых при каждом
// (пере)подключении. Вызывать до первого Channel().
func (m *Manager) AddQueue(name string) {
	if name == "" {
		return
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	for _, q := range m.queues {
		if q == name {
			return
		}
	}
	m.queues = append(m.queues, name)
}

// Channel возвращает живой канал RabbitMQ, переподключаясь при необходимости.
// Возвращённый канал может умереть в любой момент — вызывающий код должен
// повторить операцию один раз при ошибке (тогда Channel() переподключится).
func (m *Manager) Channel() (*amqp.Channel, error) {
	m.mu.Lock()
	defer m.mu.Unlock()

	return m.channelLocked()
}

// WithChannel выполняет операцию на общем канале строго последовательно.
// AMQP-канал не поддерживает несколько одновременных RPC-вызовов: например,
// два запроса /api/system/stats от разных браузеров не должны одновременно
// выполнять QueueInspect на одном канале.
//
// При ошибке канал считается недействительным и пересоздаётся при следующем
// обращении. Это безопаснее, чем повторно использовать канал после AMQP-
// исключения.
func (m *Manager) WithChannel(fn func(*amqp.Channel) error) error {
	if fn == nil {
		return fmt.Errorf("rabbitmq: operation is nil")
	}

	m.opMu.Lock()
	defer m.opMu.Unlock()

	ch, err := m.Channel()
	if err != nil {
		return err
	}
	if err := fn(ch); err != nil {
		m.mu.Lock()
		if m.ch == ch {
			m.teardownLocked()
		}
		m.mu.Unlock()
		return err
	}
	return nil
}

// channelLocked возвращает живой канал; вызывается с удержанием m.mu.
func (m *Manager) channelLocked() (*amqp.Channel, error) {
	if m.ch != nil && !m.ch.IsClosed() && m.conn != nil && !m.conn.IsClosed() {
		return m.ch, nil
	}
	return m.reconnectLocked()
}

// reconnectLocked рвёт старое соединение и устанавливает новое (под mu).
func (m *Manager) reconnectLocked() (*amqp.Channel, error) {
	m.teardownLocked()

	if m.url == "" {
		return nil, fmt.Errorf("rabbitmq: RABBITMQ_URL is empty")
	}

	var lastErr error
	for i, pause := range reconnectPauses {
		if pause > 0 {
			time.Sleep(pause)
		}
		conn, err := amqp.DialConfig(m.url, amqp.Config{
			Dial:      amqp.DefaultDial(dialTimeout),
			Heartbeat: 10 * time.Second,
			Locale:    "en_US",
		})
		if err != nil {
			lastErr = err
			m.logger.Errorf("[RABBIT] Dial attempt %d/%d failed: %v", i+1, len(reconnectPauses), err)
			continue
		}
		ch, err := conn.Channel()
		if err != nil {
			_ = conn.Close()
			lastErr = err
			continue
		}
		// Очереди декларируются идемпотентно: это переживает и перезапуск
		// брокера (durable), и смену соединения.
		declareFailed := false
		for _, q := range m.queues {
			if _, err := ch.QueueDeclare(q, true, false, false, false, nil); err != nil {
				lastErr = err
				declareFailed = true
				break
			}
		}
		if declareFailed {
			_ = ch.Close()
			_ = conn.Close()
			continue
		}
		m.conn, m.ch = conn, ch
		m.logger.Infof("[RABBIT] Connected (attempt %d/%d), queues %v declared", i+1, len(reconnectPauses), m.queues)
		go m.watchClose(conn)
		return ch, nil
	}
	return nil, fmt.Errorf("rabbitmq: reconnect failed after %d attempts: %w", len(reconnectPauses), lastErr)
}

// teardownLocked закрывает текущие канал и соединение (под mu).
func (m *Manager) teardownLocked() {
	if m.ch != nil {
		_ = m.ch.Close()
		m.ch = nil
	}
	if m.conn != nil {
		_ = m.conn.Close()
		m.conn = nil
	}
}

// watchClose дожидается закрытия соединения: инвалидирует кэш, чтобы
// следующий вызов Channel() переподключился, и логирует внезапные обрывы.
func (m *Manager) watchClose(conn *amqp.Connection) {
	notify := conn.NotifyClose(make(chan *amqp.Error, 1))
	amqpErr, ok := <-notify
	if !ok {
		return
	}

	m.mu.Lock()
	mine := m.conn == conn
	if mine {
		m.ch = nil
		m.conn = nil
	}
	m.mu.Unlock()

	// amqp.ErrClosed — намеренное закрытие (teardownLocked), не сбой
	if mine && amqpErr != amqp.ErrClosed {
		m.logger.Errorf("[RABBIT] Connection lost: %v — reconnecting on next use", amqpErr)
	}
}

// Close закрывает соединение при завершении работы приложения.
func (m *Manager) Close() {
	m.opMu.Lock()
	defer m.opMu.Unlock()

	m.mu.Lock()
	defer m.mu.Unlock()
	m.teardownLocked()
}
