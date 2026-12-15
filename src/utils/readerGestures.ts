export type TapZone = 'left' | 'center' | 'right';
export type TapAction = 'prev' | 'next' | 'toggle-chrome';

export const LEFT_TAP_ZONE_BOUNDARY = 0.3;
export const RIGHT_TAP_ZONE_BOUNDARY = 0.7;
export const DEFAULT_TAP_ZONE_LEFT_RATIO = 0.3;
export const DEFAULT_TAP_ZONE_RIGHT_RATIO = 0.3;
export const MIN_TAP_ZONE_CENTER_RATIO = 0.1;

export interface TapZoneRatios {
    left: number;
    center: number;
    right: number;
}

/**
 * Normalizes user-configured left/right tap-zone ratios (0..1) while always preserving
 * at least 10% center zone so the user can never lock themselves out of reader menus.
 */
export function normalizeTapZoneRatios(
    leftRatio?: number,
    rightRatio?: number,
): TapZoneRatios {
    const rawL =
        typeof leftRatio === 'number' && Number.isFinite(leftRatio)
            ? leftRatio
            : DEFAULT_TAP_ZONE_LEFT_RATIO;
    const rawR =
        typeof rightRatio === 'number' && Number.isFinite(rightRatio)
            ? rightRatio
            : DEFAULT_TAP_ZONE_RIGHT_RATIO;
    let left = Math.max(0, Math.min(0.85, rawL));
    let right = Math.max(0, Math.min(0.85, rawR));
    const maxSum = 1 - MIN_TAP_ZONE_CENTER_RATIO;
    if (left + right > maxSum) {
        const scale = maxSum / (left + right);
        left *= scale;
        right *= scale;
    }
    left = Math.round(left * 100) / 100;
    right = Math.round(right * 100) / 100;
    if (left + right > maxSum) {
        right = Math.max(0, Math.round((maxSum - left) * 100) / 100);
    }
    const center = Math.max(
        MIN_TAP_ZONE_CENTER_RATIO,
        Math.round((1 - left - right) * 100) / 100,
    );
    return { left, center, right };
}

export function resolveTapZone(
    relX: number,
    ratios?: { leftRatio?: number; rightRatio?: number },
): TapZone {
    const { left, right } = normalizeTapZoneRatios(ratios?.leftRatio, ratios?.rightRatio);
    if (left > 0 && relX < left) return 'left';
    if (right > 0 && relX > 1 - right) return 'right';
    return 'center';
}

export function resolveTapAction(
    relX: number,
    options: {
        isVerticalRtl?: boolean;
        tapZonesEnabled?: boolean;
        leftRatio?: number;
        rightRatio?: number;
    } = {},
): TapAction {
    if (options.tapZonesEnabled === false) return 'toggle-chrome';
    const zone = resolveTapZone(relX, options);
    if (zone === 'center') return 'toggle-chrome';
    if (zone === 'left') {
        return options.isVerticalRtl ? 'next' : 'prev';
    }
    return options.isVerticalRtl ? 'prev' : 'next';
}

export function resolveHorizontalSwipe(
    dx: number,
    dy: number,
    options: { isVerticalRtl?: boolean; thresholdPx?: number } = {},
): 'prev' | 'next' | null {
    const threshold = options.thresholdPx ?? 48;
    if (Math.abs(dx) < threshold) return null;
    if (Math.abs(dx) <= Math.abs(dy) * 1.15) return null;
    if (dx < 0) {
        return options.isVerticalRtl ? 'prev' : 'next';
    }
    return options.isVerticalRtl ? 'next' : 'prev';
}

/**
 * Velocity-aware swipe commit used by paginated touch dragging:
 * commits either on a quick thumb flick (`|vx| >= 0.32 px/ms` and `|dx| >= 18px`)
 * or when dragged past 22% of the viewport width.
 */
export function resolveFlickSwipe(
    dx: number,
    dy: number,
    velocityPxPerMs: number,
    viewportWidth: number,
    options: { isVerticalRtl?: boolean } = {},
): 'prev' | 'next' | null {
    const absDx = Math.abs(dx);
    const absDy = Math.abs(dy);
    if (absDx < 18) return null;
    if (absDx <= absDy * 1.05) return null;

    const distanceThreshold = Math.min(Math.max(52, viewportWidth * 0.22), 140);
    const isFlick =
        Math.abs(velocityPxPerMs) >= 0.32 &&
        Math.sign(velocityPxPerMs) === Math.sign(dx);

    if (!isFlick && absDx < distanceThreshold) return null;

    if (dx < 0) {
        return options.isVerticalRtl ? 'prev' : 'next';
    }
    return options.isVerticalRtl ? 'next' : 'prev';
}

/**
 * Applies full 1:1 follow within valid travel bounds and soft rubber-band damping
 * only when dragging past the absolute start or end of the book.
 */
export function applyEdgeRubberBand(
    dx: number,
    viewportWidth: number,
    canTravelInDirection: boolean,
): number {
    const maxFree = Math.max(180, viewportWidth * 0.94);
    if (canTravelInDirection) {
        return Math.max(-maxFree, Math.min(maxFree, dx));
    }
    const damped = dx * 0.26;
    return Math.max(-96, Math.min(96, damped));
}

export function resolveBoundaryOverscroll(
    dy: number,
    dx: number,
    boundary: { atTop: boolean; atBottom: boolean },
    thresholdPx = 65,
): 'prev' | 'next' | null {
    if (Math.abs(dy) < thresholdPx) return null;
    if (Math.abs(dy) <= Math.abs(dx) * 1.3) return null;
    // Dragging finger upward (dy < 0) while already at bottom -> advance to next chapter
    if (dy < 0 && boundary.atBottom) return 'next';
    // Dragging finger downward (dy > 0) while already at top -> go to previous chapter
    if (dy > 0 && boundary.atTop) return 'prev';
    return null;
}

/**
 * Boundary overscroll chapter switch for vertical-rl horizontal scroll containers:
 * - At the left end (`atEnd`) and dragging rightward (`dx > 0`) -> advance to next chapter
 * - At the right start (`atStart`) and dragging leftward (`dx < 0`) -> go to previous chapter
 */
export function resolveVerticalBoundaryOverscroll(
    dx: number,
    dy: number,
    boundary: { atStart: boolean; atEnd: boolean },
    thresholdPx = 65,
): 'prev' | 'next' | null {
    if (Math.abs(dx) < thresholdPx) return null;
    if (Math.abs(dx) <= Math.abs(dy) * 1.3) return null;
    if (dx > 0 && boundary.atEnd) return 'next';
    if (dx < 0 && boundary.atStart) return 'prev';
    return null;
}
