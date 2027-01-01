/**
 * Lightweight Accessible Modal Controller
 */

export function openModal(modalEl) {
    if (!modalEl) return;
    modalEl.classList.remove('hidden');
    requestAnimationFrame(() => modalEl.classList.add('open'));
    document.body.classList.add('modal-open');
}

export function closeModal(modalEl) {
    if (!modalEl) return;
    modalEl.classList.remove('open');
    document.body.classList.remove('modal-open');
    setTimeout(() => {
        if (!modalEl.classList.contains('open')) {
            modalEl.classList.add('hidden');
        }
    }, 200);
}

export function bindModalClose(modalEl) {
    if (!modalEl) return;
    modalEl.querySelectorAll('[data-close-modal]').forEach((btn) => {
        btn.addEventListener('click', () => closeModal(modalEl));
    });
    modalEl.addEventListener('click', (e) => {
        if (e.target === modalEl) closeModal(modalEl);
    });
}
