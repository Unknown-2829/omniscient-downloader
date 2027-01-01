/**
 * Dynamic Ambient Orb Tinting
 * Safely samples only same-origin / data / blob images so external CDNs without
 * Access-Control-Allow-Origin (like YouTube i.ytimg.com) never trigger console CORS errors.
 */

export function resetAmbientTint() {
    const root = document.documentElement;
    root.style.setProperty('--orb-tint-1', '#8a2be2');
    root.style.setProperty('--orb-tint-2', '#4158d0');
    root.style.setProperty('--orb-tint-3', '#ff2a5f');
}

function isSameOriginOrLocal(url) {
    if (!url) return false;
    if (url.startsWith('data:') || url.startsWith('blob:')) return true;
    try {
        return new URL(url, window.location.href).origin === window.location.origin;
    } catch {
        return false;
    }
}

export function applyAmbientTintFromUrl(imageUrl) {
    if (!isSameOriginOrLocal(imageUrl)) return;
    const probe = new Image();
    probe.onload = () => {
        try {
            const canvas = document.createElement('canvas');
            const size = 24;
            canvas.width = size;
            canvas.height = size;
            const ctx = canvas.getContext('2d', { willReadFrequently: true });
            ctx.drawImage(probe, 0, 0, size, size);
            const { data } = ctx.getImageData(0, 0, size, size);

            let rSum = 0;
            let gSum = 0;
            let bSum = 0;
            let count = 0;

            for (let i = 0; i < data.length; i += 4) {
                const r = data[i];
                const g = data[i + 1];
                const b = data[i + 2];
                const a = data[i + 3];
                if (a < 180) continue;
                const max = Math.max(r, g, b);
                const min = Math.min(r, g, b);
                if (max < 40 || min > 235) continue;
                rSum += r;
                gSum += g;
                bSum += b;
                count++;
            }

            if (count < 10) return;
            const r = Math.min(255, Math.round((rSum / count) * 1.15));
            const g = Math.min(255, Math.round((gSum / count) * 1.15));
            const b = Math.min(255, Math.round((bSum / count) * 1.15));
            document.documentElement.style.setProperty('--orb-tint-1', `rgb(${r}, ${g}, ${b})`);
        } catch {
            // Silently keep default signature orbs
        }
    };
    probe.onerror = () => {};
    probe.src = imageUrl;
}
