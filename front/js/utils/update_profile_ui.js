import { getInitials } from './get_initials.js';
import { safeHttpsUrl } from './html.js';

export function updateProfileUI(user,userAvatarSmall,userAvatarLarge,profileName,profileEmail,profileDropdown) {
    if (user) {
        let currentUser = user;
        const initials = getInitials(user.displayName);
        // Только https-URL: photoURL приходит из внешнего профиля (Firebase),
        // подставлять произвольную строку в src через innerHTML нельзя.
        const photoURL = safeHttpsUrl(user.photoURL);
        // Обновляем маленький аватар в header
        if (photoURL) {
            userAvatarSmall.textContent = '';
            const img = document.createElement('img');
            img.src = photoURL;
            img.alt = 'Avatar';
            img.referrerPolicy = 'no-referrer';
            userAvatarSmall.appendChild(img);
        } else {
            userAvatarSmall.textContent = initials;
        }
        // Обновляем большой аватар в dropdown
        if (photoURL) {
            userAvatarLarge.textContent = '';
            const img = document.createElement('img');
            img.src = photoURL;
            img.alt = 'Avatar';
            img.referrerPolicy = 'no-referrer';
            userAvatarLarge.appendChild(img);
        } else {
            userAvatarLarge.textContent = initials;
        }
        // Обновляем имя и email
        profileName.textContent = user.displayName || 'Без имени';
        profileEmail.textContent = user.email || 'Нет email';
        return currentUser
    } else {
        // Сбрасываем UI, если пользователь вышел
        let currentUser = null;
        userAvatarSmall.textContent = '?';
        userAvatarLarge.textContent = '?';
        profileName.textContent = 'Загрузка...';
        profileEmail.textContent = 'Загрузка...';
        profileDropdown.classList.remove('show');
        return currentUser
    }
    
}