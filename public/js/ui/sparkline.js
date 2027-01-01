/**
 * Tiny zero-dependency Canvas Sparkline renderer for live download speeds
 */

export function drawSparkline(canvas, values = []) {
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const width = canvas.clientWidth || 120;
    const height = canvas.clientHeight || 28;
    if (canvas.width !== width * dpr || canvas.height !== height * dpr) {
        canvas.width = width * dpr;
        canvas.height = height * dpr;
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);

    if (!values || values.length < 2) return;

    const max = Math.max(...values, 1024);
    const pad = 2;
    const usableH = height - pad * 2;
    const stepX = width / (values.length - 1);

    const grad = ctx.createLinearGradient(0, 0, width, 0);
    grad.addColorStop(0, '#ff2a5f');
    grad.addColorStop(1, '#8a2be2');

    const fillGrad = ctx.createLinearGradient(0, 0, 0, height);
    fillGrad.addColorStop(0, 'rgba(138, 43, 226, 0.32)');
    fillGrad.addColorStop(1, 'rgba(255, 42, 95, 0)');

    ctx.beginPath();
    values.forEach((v, i) => {
        const x = i * stepX;
        const y = height - pad - (v / max) * usableH;
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
    });
    ctx.strokeStyle = grad;
    ctx.lineWidth = 1.75;
    ctx.lineJoin = 'round';
    ctx.stroke();

    ctx.lineTo(width, height);
    ctx.lineTo(0, height);
    ctx.closePath();
    ctx.fillStyle = fillGrad;
    ctx.fill();
}
