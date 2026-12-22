// Import UI: сырые данные Phoenix (.zip) → S3 → очередь phoenix_conversion_tasks
import { getCurrentToken } from '../../utils/currentToken.js';
import { getCurrentSolutionID } from '../../utils/currentSolution.js';
import { t } from '../../i18n/i18n.js';

/**
 * Инициализация вкладки Phoenix.
 * @returns {{ resetUI: Function }}
 */
export function initPhoenixImport() {
    const uploadArea = document.getElementById('phoenix-upload-area');
    const fileInput = document.getElementById('phoenix-file-input');
    const controls = document.getElementById('phoenix-controls');
    const fileInfo = document.getElementById('phoenix-file-info');
    const submitBtn = document.getElementById('phoenix-submit-btn');
    const progressWrap = document.getElementById('phoenix-upload-progress');
    const progressBar = document.getElementById('phoenix-progress-bar');
    const progressPercent = document.getElementById('phoenix-progress-percent');
    const messageEl = document.getElementById('phoenix-upload-message');

    let selectedFile = null;

    function resetUI() {
        selectedFile = null;
        if (fileInput) fileInput.value = '';
        if (controls) controls.classList.add('hidden');
        if (fileInfo) fileInfo.textContent = '';
        if (progressWrap) progressWrap.classList.add('hidden');
        if (progressBar) progressBar.style.width = '0%';
        if (progressPercent) progressPercent.textContent = '0%';
        if (messageEl) {
            messageEl.classList.add('hidden');
            messageEl.textContent = '';
            messageEl.className = 'upload-message hidden';
        }
        if (submitBtn) submitBtn.disabled = false;
    }

    function showMessage(text, kind) {
        if (!messageEl) return;
        messageEl.textContent = text;
        messageEl.className = `upload-message ${kind || 'info'}`;
        messageEl.classList.remove('hidden');
    }

    function handleFile(file) {
        if (!file) return;
        if (!file.name.toLowerCase().endsWith('.zip')) {
            showMessage(t('Пожалуйста, выберите файл с расширением .zip'), 'error');
            return;
        }
        selectedFile = file;
        if (fileInfo) {
            fileInfo.textContent = `${file.name} (${(file.size / (1024 * 1024)).toFixed(2)} MB)`;
        }
        if (controls) controls.classList.remove('hidden');
        if (messageEl) {
            messageEl.classList.add('hidden');
            messageEl.textContent = '';
        }
    }

    if (uploadArea && fileInput) {
        uploadArea.addEventListener('click', () => fileInput.click());

        uploadArea.addEventListener('dragover', (e) => {
            e.preventDefault();
            uploadArea.classList.add('dragover');
        });
        uploadArea.addEventListener('dragleave', () => uploadArea.classList.remove('dragover'));
        uploadArea.addEventListener('drop', (e) => {
            e.preventDefault();
            uploadArea.classList.remove('dragover');
            if (e.dataTransfer.files.length > 0) handleFile(e.dataTransfer.files[0]);
        });
        fileInput.addEventListener('change', (e) => {
            if (e.target.files.length > 0) handleFile(e.target.files[0]);
        });
    }

    async function submitPhoenixData() {
        if (!selectedFile) {
            showMessage(t('Сначала выберите zip-архив Phoenix'), 'error');
            return;
        }
        const solutionId = getCurrentSolutionID();
        if (!solutionId) {
            showMessage(t('Сначала выберите или создайте решение'), 'error');
            return;
        }
        const token = getCurrentToken();
        if (!token) {
            showMessage(t('Требуется авторизация'), 'error');
            return;
        }

        if (submitBtn) submitBtn.disabled = true;
        if (progressWrap) progressWrap.classList.remove('hidden');
        if (progressBar) progressBar.style.width = '0%';
        if (progressPercent) progressPercent.textContent = '0%';
        showMessage(t('Загрузка архива...'), 'info');

        const formData = new FormData();
        formData.append('file', selectedFile);

        try {
            const response = await new Promise((resolve, reject) => {
                const xhr = new XMLHttpRequest();
                xhr.open('POST', `/api/users/self/solutions/${encodeURIComponent(solutionId)}/raw-upload`);
                xhr.setRequestHeader('Authorization', `Bearer ${token}`);
                xhr.upload.addEventListener('progress', (e) => {
                    if (!e.lengthComputable) return;
                    const pct = Math.round((e.loaded / e.total) * 100);
                    if (progressBar) progressBar.style.width = `${pct}%`;
                    if (progressPercent) progressPercent.textContent = `${pct}%`;
                });
                xhr.addEventListener('load', () => {
                    let body = null;
                    try {
                        body = JSON.parse(xhr.responseText);
                    } catch (_) {
                        body = null;
                    }
                    if (xhr.status >= 200 && xhr.status < 300) {
                        resolve(body || {});
                    } else {
                        reject(new Error((body && (body.error || body.message)) || `HTTP ${xhr.status}`));
                    }
                });
                xhr.addEventListener('error', () => reject(new Error('Network error')));
                xhr.addEventListener('abort', () => reject(new Error('Aborted')));
                xhr.send(formData);
            });

            const taskPart = response.task_id ? ` Task ID: ${response.task_id}` : '';
            showMessage(`${t('Архив загружен и задача отправлена в очередь!')}${taskPart}`, 'success');
        } catch (err) {
            showMessage(`${t('Ошибка загрузки:')} ${err.message}`, 'error');
        } finally {
            if (submitBtn) submitBtn.disabled = false;
        }
    }

    if (submitBtn) {
        submitBtn.addEventListener('click', submitPhoenixData);
    }

    return { resetUI };
}
