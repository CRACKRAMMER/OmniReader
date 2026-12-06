import { useEffect, useRef, useState } from 'react';
import {
    hexToRgb,
    hsvToRgb,
    isValidHexColor,
    normalizeHexColor,
    rgbToHex,
    rgbToHsv,
} from '../../utils/readerThemes.ts';

const WHEEL_SIZE = 168;

export function RgbColorWheel({
    value,
    onChange,
    brightnessLabel = 'Brightness',
    testId = 'rgb-color-wheel',
}: {
    value: string;
    onChange: (hex: string) => void;
    brightnessLabel?: string;
    testId?: string;
}) {
    const normalized = normalizeHexColor(value, '#f7f5f0');
    const canvasRef = useRef<HTMLCanvasElement | null>(null);
    const draggingRef = useRef(false);

    const [hsv, setHsv] = useState(() => {
        const rgb = hexToRgb(normalized);
        return rgbToHsv(rgb.r, rgb.g, rgb.b);
    });
    const [hexInput, setHexInput] = useState(normalized.toUpperCase());

    // Sync internal wheel state when caller switches target color externally
    const lastEmittedRef = useRef(normalized);
    useEffect(() => {
        if (normalized !== lastEmittedRef.current) {
            lastEmittedRef.current = normalized;
            const rgb = hexToRgb(normalized);
            const nextHsv = rgbToHsv(rgb.r, rgb.g, rgb.b);
            queueMicrotask(() => {
                setHsv(prev => ({
                    h: nextHsv.s > 0.01 ? nextHsv.h : prev.h,
                    s: nextHsv.s,
                    v: nextHsv.v,
                }));
                setHexInput(normalized.toUpperCase());
            });
        }
    }, [normalized]);

    // Render crisp circular Hue/Saturation wheel onto HiDPI Canvas whenever brightness (V) changes
    useEffect(() => {
        const canvas = canvasRef.current;
        if (!canvas) return;
        const ctx = canvas.getContext('2d');
        if (!ctx) return;

        const dpr = Math.min(2, typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1);
        const pxSize = Math.round(WHEEL_SIZE * dpr);
        if (canvas.width !== pxSize || canvas.height !== pxSize) {
            canvas.width = pxSize;
            canvas.height = pxSize;
        }

        const img = ctx.createImageData(pxSize, pxSize);
        const data = img.data;
        const radius = pxSize / 2;
        const v = hsv.v;

        for (let y = 0; y < pxSize; y++) {
            const dy = y - radius + 0.5;
            for (let x = 0; x < pxSize; x++) {
                const dx = x - radius + 0.5;
                const dist = Math.hypot(dx, dy);
                const idx = (y * pxSize + x) * 4;
                if (dist > radius) {
                    data[idx + 3] = 0;
                    continue;
                }
                const sat = Math.min(1, dist / radius);
                let deg = (Math.atan2(dy, dx) * 180) / Math.PI;
                if (deg < 0) deg += 360;
                const { r, g, b } = hsvToRgb(deg, sat, v);
                data[idx] = r;
                data[idx + 1] = g;
                data[idx + 2] = b;
                // Soft 1px edge anti-aliasing
                const edgeAlpha = dist > radius - 1 ? Math.max(0, radius - dist) : 1;
                data[idx + 3] = Math.round(edgeAlpha * 255);
            }
        }
        ctx.putImageData(img, 0, 0);
    }, [hsv.v]);

    const emitHsv = (nextH: number, nextS: number, nextV: number) => {
        const clamped = {
            h: ((nextH % 360) + 360) % 360,
            s: Math.max(0, Math.min(1, nextS)),
            v: Math.max(0, Math.min(1, nextV)),
        };
        setHsv(clamped);
        const { r, g, b } = hsvToRgb(clamped.h, clamped.s, clamped.v);
        const hex = rgbToHex(r, g, b);
        lastEmittedRef.current = hex;
        setHexInput(hex.toUpperCase());
        onChange(hex);
    };

    const pickFromClientPoint = (clientX: number, clientY: number) => {
        const canvas = canvasRef.current;
        if (!canvas) return;
        const rect = canvas.getBoundingClientRect();
        const radius = rect.width / 2;
        const dx = clientX - (rect.left + radius);
        const dy = clientY - (rect.top + radius);
        const dist = Math.min(radius, Math.hypot(dx, dy));
        let deg = (Math.atan2(dy, dx) * 180) / Math.PI;
        if (deg < 0) deg += 360;
        const sat = dist / Math.max(1, radius);
        emitHsv(deg, sat, hsv.v);
    };

    const rgb = hsvToRgb(hsv.h, hsv.s, hsv.v);
    const fullBrightRgb = hsvToRgb(hsv.h, hsv.s, 1);
    const fullBrightHex = rgbToHex(fullBrightRgb.r, fullBrightRgb.g, fullBrightRgb.b);

    const angleRad = (hsv.h * Math.PI) / 180;
    const thumbRadius = WHEEL_SIZE / 2;
    const thumbX = thumbRadius + Math.cos(angleRad) * hsv.s * (thumbRadius - 2);
    const thumbY = thumbRadius + Math.sin(angleRad) * hsv.s * (thumbRadius - 2);

    const updateChannel = (channel: 'r' | 'g' | 'b', raw: string) => {
        const num = Math.max(0, Math.min(255, Number.parseInt(raw || '0', 10) || 0));
        const next = { ...rgb, [channel]: num };
        const nextHsv = rgbToHsv(next.r, next.g, next.b);
        const hex = rgbToHex(next.r, next.g, next.b);
        setHsv(prev => ({
            h: nextHsv.s > 0.01 ? nextHsv.h : prev.h,
            s: nextHsv.s,
            v: nextHsv.v,
        }));
        lastEmittedRef.current = hex;
        setHexInput(hex.toUpperCase());
        onChange(hex);
    };

    return (
        <div data-testid={testId} className="flex flex-col items-center gap-3 w-full">
            {/* Circular Interactive Hue-Saturation Wheel */}
            <div
                style={{ width: WHEEL_SIZE, height: WHEEL_SIZE }}
                className="relative rounded-full shadow-inner ring-1 ring-[var(--border-strong)] select-none touch-none shrink-0"
                onPointerDown={e => {
                    draggingRef.current = true;
                    e.currentTarget.setPointerCapture(e.pointerId);
                    pickFromClientPoint(e.clientX, e.clientY);
                }}
                onPointerMove={e => {
                    if (draggingRef.current) {
                        pickFromClientPoint(e.clientX, e.clientY);
                    }
                }}
                onPointerUp={() => {
                    draggingRef.current = false;
                }}
                onPointerCancel={() => {
                    draggingRef.current = false;
                }}
            >
                <canvas
                    ref={canvasRef}
                    data-testid={`${testId}-canvas`}
                    style={{ width: WHEEL_SIZE, height: WHEEL_SIZE }}
                    className="block rounded-full cursor-crosshair"
                />
                {/* Draggable Thumb Indicator */}
                <span
                    aria-hidden="true"
                    style={{
                        left: `${thumbX}px`,
                        top: `${thumbY}px`,
                        backgroundColor: rgbToHex(rgb.r, rgb.g, rgb.b),
                    }}
                    className="pointer-events-none absolute -translate-x-1/2 -translate-y-1/2 w-5 h-5 rounded-full border-2 border-white shadow-[0_0_0_1.5px_rgba(0,0,0,0.45)]"
                />
            </div>

            {/* Brightness (Value) Gradient Bar */}
            <label className="w-full flex flex-col gap-1 text-xs">
                <div className="flex justify-between text-[var(--text-secondary)]">
                    <span>{brightnessLabel}</span>
                    <span className="font-mono tabular-nums">{Math.round(hsv.v * 100)}%</span>
                </div>
                <input
                    type="range"
                    min={0}
                    max={100}
                    step={1}
                    value={Math.round(hsv.v * 100)}
                    data-testid={`${testId}-brightness`}
                    onChange={e => emitHsv(hsv.h, hsv.s, Number(e.target.value) / 100)}
                    style={{
                        background: `linear-gradient(90deg, #000000 0%, ${fullBrightHex} 100%)`,
                    }}
                    className="w-full h-2.5 rounded-full appearance-none cursor-pointer accent-white border border-[var(--border-subtle)]"
                />
            </label>

            {/* R / G / B & HEX Controls */}
            <div className="w-full grid grid-cols-4 gap-1.5 text-[11px]">
                {(['r', 'g', 'b'] as const).map(ch => (
                    <label
                        key={ch}
                        className="flex flex-col gap-0.5 rounded-lg bg-[var(--bg-surface)] border border-[var(--border-subtle)] px-2 py-1"
                    >
                        <span className="text-[10px] font-semibold uppercase text-[var(--text-muted)]">
                            {ch}
                        </span>
                        <input
                            type="number"
                            min={0}
                            max={255}
                            value={rgb[ch]}
                            data-testid={`${testId}-${ch}`}
                            onChange={e => updateChannel(ch, e.target.value)}
                            className="w-full bg-transparent text-xs font-mono text-[var(--text-primary)] outline-none tabular-nums"
                        />
                    </label>
                ))}
                <label className="flex flex-col gap-0.5 rounded-lg bg-[var(--bg-surface)] border border-[var(--border-subtle)] px-2 py-1">
                    <span className="text-[10px] font-semibold uppercase text-[var(--text-muted)]">
                        HEX
                    </span>
                    <input
                        type="text"
                        maxLength={7}
                        value={hexInput}
                        data-testid={`${testId}-hex`}
                        onChange={e => {
                            const raw = e.target.value.trim();
                            setHexInput(raw);
                            const candidate = raw.startsWith('#') ? raw : `#${raw}`;
                            if (isValidHexColor(candidate)) {
                                const norm = normalizeHexColor(candidate);
                                const nextRgb = hexToRgb(norm);
                                const nextHsv = rgbToHsv(nextRgb.r, nextRgb.g, nextRgb.b);
                                setHsv(prev => ({
                                    h: nextHsv.s > 0.01 ? nextHsv.h : prev.h,
                                    s: nextHsv.s,
                                    v: nextHsv.v,
                                }));
                                lastEmittedRef.current = norm;
                                onChange(norm);
                            }
                        }}
                        className="w-full bg-transparent text-xs font-mono text-[var(--text-primary)] outline-none uppercase"
                    />
                </label>
            </div>
        </div>
    );
}
