//main.js
import { loadAndDisplaySolutions } from './utils/load_and_display_solutions.js';
import { updateProfileUI } from './utils/update_profile_ui.js';
import { openCreateSolutionModal, closeCreateSolutionModal, showCreateSolutionError, hideCreateSolutionError } from './utils/solution_modal_handler.js'
import { handleFileUpload } from './utils/upload_file_form.js'
import { initCoarseGenerator } from './utils/dashboardCoarseIntegration.js';
import { getCurrentToken, setCurrentToken } from './utils/currentToken.js';
import { initGuestPreview, teardownGuestPreview } from './utils/guestPreview.js';
import { t } from './i18n/i18n.js';
export { currentIDToken}


let auth;
let currentUser = null;
let currentIDToken = null; // Храним токен для использования в API запросах

// Элементы DOM
const elements = {
    userAvatarSmall: document.getElementById('user-avatar-small'),
    profileDropdown: document.getElementById('profile-dropdown'),
    userAvatarLarge: document.getElementById('user-avatar-large'),
    profileName: document.getElementById('profile-name'),
    profileEmail: document.getElementById('profile-email'),
    logoutBtn: document.getElementById('logout-btn'),
    googleLoginBtn: document.getElementById('google-login-btn'),
    loginError: document.getElementById('login-error'),
    guestPreviewSection: document.getElementById('guest-preview-section'),
    guestPreviewViewer: document.getElementById('guest-preview-viewer'),
    blockLeft: document.querySelector('.block-left'),
    blockRight: document.querySelector('.block-right'),
    solutionsListPlaceholder: document.getElementById('solutions-list-placeholder'),
    solutionsListContainer: document.getElementById('solutions-list-container'),
    solutionDetailsPlaceholder: document.getElementById('solution-details-placeholder'),
    solutionDetailsContainer: document.getElementById('solution-details-container'),
    fileUploadSection: document.getElementById('file-upload-section'),
    createSolutionBtn: document.getElementById('create-solution-btn'),
    createSolutionModal: document.getElementById('create-solution-modal'),
    closeModalBtn: document.querySelector('.close'),
    cancelCreateBtn: document.getElementById('cancel-create-btn'),
    createSolutionForm: document.getElementById('create-solution-form'),
    solutionNameInput: document.getElementById('solution-name'),
    createSolutionError: document.getElementById('create-solution-error'),

    sendToQueueWidget: document.getElementById('send-to-queue-widget'),
    sendToQueueBtn: document.getElementById('send-to-queue-btn'),
    sendToQueueStatus: document.getElementById('send-to-queue-status'),

};

//console.log(elements.solutionsListContainer);
try {
    if (typeof firebaseConfig !== 'undefined') {
        if (!firebase.apps.length) {
            firebase.initializeApp(firebaseConfig);
        } else {
            firebase.app();
        }
        auth = firebase.auth();
    } else {
        console.error("Конфигурация firebaseConfig не найдена!");
        // Показать ошибку в UI, если нужно
    }
} catch (e) {
    console.error("Ошибка инициализации Firebase:", e);
    // Показать ошибку в UI, если нужно
}

// Переключает UI между рабочим режимом (пользователь вошёл) и гостевым
// (предпросмотр 3D-модели из preview.zip + кнопка входа через Google).
function enterUserMode() {
    document.body.classList.remove('guest-mode');
    if (elements.googleLoginBtn) {
        elements.googleLoginBtn.classList.add('hidden');
        elements.googleLoginBtn.disabled = false;
    }
    if (elements.loginError) elements.loginError.classList.add('hidden');
    if (elements.userAvatarSmall) elements.userAvatarSmall.classList.remove('hidden');
    if (elements.guestPreviewSection) elements.guestPreviewSection.classList.add('hidden');
    teardownGuestPreview();
}

function enterGuestMode() {
    document.body.classList.add('guest-mode');
    if (elements.googleLoginBtn) {
        elements.googleLoginBtn.classList.remove('hidden');
        elements.googleLoginBtn.disabled = false;
    }
    if (elements.userAvatarSmall) elements.userAvatarSmall.classList.add('hidden');
    if (elements.profileDropdown) elements.profileDropdown.classList.remove('show');
    if (elements.guestPreviewSection) elements.guestPreviewSection.classList.remove('hidden');
    initGuestPreview(elements.guestPreviewViewer);
}

if (auth) {
    auth.onAuthStateChanged((user) => {
        if (user) {
            currentUser = user;
            console.log("[AUTH] Пользователь аутентифицирован:", user.uid);
            enterUserMode();

            user.getIdToken(true)
                .then((idToken) => {
                    console.log("[TOKEN] Получен ID токен");
                    currentIDToken = idToken;
                    setCurrentToken(idToken);

                    return fetch('/api/users/self', {
                        method: 'POST',
                        headers: {
                            'Content-Type': 'application/json',
                        },
                        body: JSON.stringify({ idToken: idToken })
                    })
                        .then(response => {
                            console.log("[API] Raw response status:", response.status);
                            console.log("[API] Raw response headers:", [...response.headers.entries()]);

                            if (!response.ok) {
                                return response.text().then(text => {
                                    console.error("[API] Error response body (text):", text); // Логируем тело ошибки
                                    throw new Error(`HTTP ${response.status}: ${text}`);
                                });
                            }

                            // Проверим, есть ли тело у ответа перед попыткой парсить JSON
                            const contentType = response.headers.get("content-type");
                            if (contentType && contentType.indexOf("application/json") !== -1) {
                                return response.json(); // Парсим JSON, если Content-Type правильный
                            } else {
                                // Если Content-Type не JSON, попробуем получить текст для отладки
                                return response.text().then(text => {
                                    console.error("[API] Expected JSON, but got:", text);
                                    throw new Error(`Expected JSON, but got ${contentType || 'no content-type'}: ${text.substring(0, 100)}...`);
                                });
                            }
                        })
                        .then(userData => {
                            console.log("[API] Данные пользователя получены");
                            currentUser = updateProfileUI(user, elements.userAvatarSmall, elements.userAvatarLarge, elements.profileName, elements.profileEmail, elements.profileDropdown);
                            return loadAndDisplaySolutions(idToken, elements.solutionsListContainer, elements.solutionsListPlaceholder, elements.solutionDetailsContainer, elements.solutionDetailsPlaceholder, elements.fileUploadSection);
                        });
                })
                .catch((error) => {
                    console.error("[ERROR] Ошибка при работе с API:", error);
                    // Можно показать ошибку в UI
                });
        } else {
            currentUser = null;
            currentIDToken = null;
            setCurrentToken(null);
            console.log("[AUTH] Пользователь не аутентифицирован");
            enterGuestMode();
        }
    });
} else {
    // Firebase не инициализирован (нет конфигурации) — показываем гостевой
    // предпросмотр; кнопка входа сообщит об ошибке инициализации.
    enterGuestMode();
}

// Кнопка входа через Google в шапке (повторяет вход с удалённой login.html)
if (elements.googleLoginBtn) {
    elements.googleLoginBtn.addEventListener('click', () => {
        const btn = elements.googleLoginBtn;
        const errorEl = elements.loginError;
        const showLoginError = (message) => {
            if (!errorEl) return;
            errorEl.textContent = message;
            errorEl.classList.remove('hidden');
        };

        if (typeof firebase === 'undefined' || !firebase.auth) {
            showLoginError(t('Ошибка инициализации приложения'));
            return;
        }
        if (errorEl) errorEl.classList.add('hidden');

        const provider = new firebase.auth.GoogleAuthProvider();
        // Принудительно показываем выбор аккаунта
        provider.setCustomParameters({
            'prompt': 'select_account'
        });

        btn.disabled = true;
        firebase.auth().signInWithPopup(provider)
            .then((result) => {
                console.log("Вход успешен:", result?.user?.uid);
                window.location.assign('/dashboard.html');
            })
            .catch((error) => {
                console.error("Ошибка входа:", error);
                btn.disabled = false;
                showLoginError(t('Ошибка входа: {0}', error?.message || String(error)));
            });
    });
}

// Открытие модального окна
if (elements.createSolutionBtn) {
    elements.createSolutionBtn.addEventListener('click', function () {
        openCreateSolutionModal(elements.createSolutionModal, elements.createSolutionError, elements.solutionNameInput, document);
    })
}

// Закрытие модального окна по клику на "X"
if (elements.closeModalBtn) {
    elements.closeModalBtn.addEventListener('click', function () { closeCreateSolutionModal(elements.createSolutionModal); })
}

// Закрытие модального окна по клику на кнопку "Отмена"
if (elements.cancelCreateBtn) {
    elements.cancelCreateBtn.addEventListener('click', function () { closeCreateSolutionModal(elements.createSolutionModal); })
}

// Закрытие модального окна по клику вне его содержимого
window.addEventListener('click', (event) => {
    if (elements.createSolutionModal && event.target === elements.createSolutionModal) {
        closeCreateSolutionModal(elements.createSolutionModal);
    }
});

// Добавляем обработчик события для формы загрузки файла
const fileUploadForm = document.getElementById('file-upload-form');
//console.log("Форма найдена:", fileUploadForm);
if (fileUploadForm) {
    //console.log("Вешаем обработчик..."); 
    fileUploadForm.addEventListener('submit', handleFileUpload);
}


// Обработка отправки формы создания решения
if (elements.createSolutionForm) {
    elements.createSolutionForm.addEventListener('submit', async (e) => {
        e.preventDefault(); // Предотвращаем стандартную отправку формы

        const solutionName = elements.solutionNameInput.value.trim();
        console.log(solutionName)
        if (!solutionName) {
            showCreateSolutionError('Пожалуйста, введите название решения.', elements.createSolutionError);
            return;
        }

        if (!currentIDToken) {
            showCreateSolutionError('Ошибка аутентификации. Пожалуйста, перезагрузите страницу.',elements.createSolutionError);
            return;
        }

        // Блокируем кнопку отправки и показываем индикатор загрузки
        const submitBtn = elements.createSolutionForm.querySelector('button[type="submit"]');
               
        submitBtn.disabled = true;
        hideCreateSolutionError(); // Скрываем предыдущие ошибки

        try {
            console.log(`[CREATE SOLUTION] Отправка запроса на создание решения: ${solutionName}`);
            const response = await fetch('/api/users/self/solutions', {
                method: 'POST',
                headers: {
                    'Authorization': `Bearer ${currentIDToken}`,
                    'Content-Type': 'application/json',
                },
                body: JSON.stringify({ name: solutionName }) // Отправляем JSON с названием
            });

            if (!response.ok) {
                const errorText = await response.text();
                console.error(`[CREATE SOLUTION] Ошибка от API:`, response.status, errorText);
                throw new Error(t('Ошибка сервера: {0}', response.status));
            }

            const newSolution = await response.json();
            console.log(`[CREATE SOLUTION] Решение создано:`, newSolution);

            // Закрываем модальное окно
            closeCreateSolutionModal(elements.createSolutionModal)

            // Перезагружаем список решений
            await loadAndDisplaySolutions(currentIDToken, elements.solutionsListContainer, elements.solutionsListPlaceholder, elements.solutionDetailsContainer, elements.solutionDetailsPlaceholder);


        } catch (error) {
            console.error(`[CREATE SOLUTION] Ошибка при создании решения:`, error);
            showCreateSolutionError(`Ошибка создания решения: ${error.message}`, elements.createSolutionError);
        } finally {
            // Разблокируем кнопку
            
            submitBtn.disabled = false;
        }
    });
}

if (elements.userAvatarSmall) {
    elements.userAvatarSmall.addEventListener('click', (event) => {
        event.stopPropagation();
        if (elements.profileDropdown) {
            elements.profileDropdown.classList.toggle('show');
        }
    });
}

if (elements.logoutBtn) {
    elements.logoutBtn.addEventListener('click', (event) => {
        event.preventDefault();
        if (auth) {
            auth.signOut()
                .then(() => {
                    window.location.href = '/dashboard.html';
                })
                .catch((error) => {
                    console.error("Ошибка выхода:", error);

                });
        }
    });
}


document.addEventListener('click', (event) => {
    if (elements.profileDropdown && elements.userAvatarSmall &&
        !elements.profileDropdown.contains(event.target) && !elements.userAvatarSmall.contains(event.target)) {
        if (elements.profileDropdown.classList.contains('show')) {
            elements.profileDropdown.classList.remove('show');
        }
    }
});
window.requestDownload = async function(s3Key) {
  console.log(`[DOWNLOAD] Запрос скачивания: ${s3Key}`);
  
  try {
    // 1. Запрашиваем presigned URL у бэкенда
    const res = await fetch(`/api/users/self/downloads/url?key=${encodeURIComponent(s3Key)}`, {
      headers: { 'Authorization': `Bearer ${currentIDToken}` }
    });
    
    if (!res.ok) {
      const errText = await res.text();
      throw new Error(t('Сервер вернул {0}: {1}', res.status, errText));
    }
    
    const { download_url } = await res.json();
    console.log(`[DOWNLOAD] Получена ссылка`);
    
    // 2. Скачиваем файл по presigned URL
    const fileRes = await fetch(download_url);
    if (!fileRes.ok) throw new Error('Не удалось скачать файл');
    
    const blob = await fileRes.blob();
    const fileName = s3Key.split('/').pop() || 'downloaded_file';
    
    // 3. Сохраняем на диск (FileSaver.js уже подключён в dashboard.html)
    if (typeof saveAs !== 'undefined') {
      saveAs(blob, fileName);
    } else {
      // Фоллбэк без FileSaver
      const url = window.URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = fileName;
      document.body.appendChild(a);
      a.click();
      a.remove();
      window.URL.revokeObjectURL(url);
    }
    
    console.log(`[DOWNLOAD] Файл ${fileName} сохранён`);
    
  } catch (error) {
    console.error(`[DOWNLOAD] Ошибка:`, error);
    alert(t('Не удалось скачать: {0}', error.message));
  }
};

// Initialize Coarse Generator (вкладки Profiles / SimPEG)
initCoarseGenerator();

// === Queue Stats Widget (количество задач в очередях RabbitMQ) ===
(function initQueueStatsWidget() {
    const widget = document.getElementById('queue-stats-widget');
    const consumersEl = document.getElementById('queue-stats-consumers');
    const pendingEl = document.getElementById('queue-stats-pending');
    const breakdownEl = document.getElementById('queue-stats-breakdown');

    if (!widget || !consumersEl) return;

    const POLL_INTERVAL_MS = 10000; // обновляем каждые 10 секунд
    const REQUEST_TIMEOUT_MS = 8000;
    let requestInFlight = false;

    function renderOffline() {
        widget.classList.remove('queue-online', 'queue-offline');
        widget.classList.add('queue-error');
        consumersEl.textContent = '—';
        if (pendingEl) pendingEl.textContent = '—';
        if (breakdownEl) breakdownEl.textContent = '';
    }

    async function fetchQueueStats() {
        if (requestInFlight) return;
        requestInFlight = true;

        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

        try {
            const response = await fetch('/api/system/stats', {
                cache: 'no-store',
                signal: controller.signal,
            });
            // Даже при 503 сервер возвращает JSON { queue_ready: false } —
            // это «брокер временно недоступен» (offline), а не ошибка сервера
            const data = await response.json().catch(() => null);
            if (!response.ok && !(data && data.queue_ready === false)) {
                throw new Error(`HTTP ${response.status}`);
            }

            if (!data || !data.queue_ready) {
                // Нет связи с RabbitMQ: количество серверов неизвестно,
                // поэтому нельзя показывать ложный ноль.
                widget.title = 'Очередь расчётов недоступна';
                renderOffline();
                return;
            }

            const queues = data.queues || {};
            const calculation = queues.calculation_tasks || {
                messages_pending: data.messages_pending || 0,
                active_consumers: data.active_consumers || 0,
            };
            const phoenix = queues.phoenix_conversion_tasks || {
                messages_pending: 0,
                active_consumers: 0,
            };
            const consumers = Number(data.active_consumers ?? calculation.active_consumers ?? 0);
            const calcPending = Number(calculation.messages_pending || 0);
            const phoenixPending = Number(phoenix.messages_pending || 0);
            const totalPending = Number(data.total_messages_pending ?? (calcPending + phoenixPending));

            // Обновляем количество консьюмеров
            consumersEl.textContent = consumers;
            if (pendingEl) pendingEl.textContent = totalPending;
            if (breakdownEl) {
                // #queue-stats-breakdown помечен data-i18n="skip" (наблюдатель его
                // не переводит), поэтому строку переводим явно через t().
                breakdownEl.textContent = t('расчёт {0} · Phoenix {1}', calcPending, phoenixPending);
            }

            // Обновляем состояние виджета
            widget.classList.remove('queue-offline', 'queue-error');
            if (consumers > 0) {
                widget.classList.add('queue-online');
            } else {
                widget.classList.add('queue-offline');
            }
            widget.title = t('Расчёт: {0} задач, {1} серверов · Phoenix: {2} задач', calcPending, consumers, phoenixPending);

        } catch (error) {
            console.warn('[QUEUE STATS] Failed to fetch:', error.message);
            widget.title = 'Не удалось получить данные очереди';
            renderOffline();
        } finally {
            clearTimeout(timeoutId);
            requestInFlight = false;
        }
    }

    // Первый запрос сразу, затем поллинг
    fetchQueueStats();
    setInterval(fetchQueueStats, POLL_INTERVAL_MS);
})();
