/**
 * Non-blocking Toast Notification System (replaces ugly browser alert() popups)
 */

import { icon } from '../icons.js';
import { escapeHtml } from '../engine/media-utils.js';

let container = null;

function ensureContainer() {
    if (container && document.body.contains(container)) return container;
    container = document.createElement('div');
    container.className = 'toast-stack';
    container.setAttribute('aria-live', 'polite');
    container.setAttribute('aria-atomic', 'false');
    document.body.appendChild(container);
    return container;
}

export function showToast(message, type = 'info', durationMs = 4200) {
    const root = ensureContainer();
    const toast = document.createElement('div');
    toast.className = `toast toast-${type}`;

    const iconName = type === 'success' ? 'check'
        : type === 'error' ? 'alert'
        : type === 'warn' ? 'alert'
        : 'info';

    toast.innerHTML = `
        <span class="toast-icon">${icon(iconName, 16)}</span>
        <span class="toast-msg">${escapeHtml(message)}</span>
        <button type="button" class="toast-close" aria-label="Dismiss">${icon('x', 14)}</button>
    `;

    const dismiss = () => {
        if (toast.dataset.closing) return;
        toast.dataset.closing = '1';
        toast.classList.add('toast-out');
        setTimeout(() => toast.remove(), 220);
    };

    toast.querySelector('.toast-close')?.addEventListener('click', dismiss);
    root.appendChild(toast);

    // Keep max 4 toasts visible
    while (root.children.length > 4) {
        root.firstElementChild?.remove();
    }

    if (durationMs > 0) {
        setTimeout(dismiss, durationMs);
    }
    return dismiss;
}
