import {
    useCallback,
    useEffect,
    useId,
    useMemo,
    useRef,
    useState,
    type KeyboardEvent,
} from 'react';
import { createPortal } from 'react-dom';
import { IconCheck, IconChevronDown, IconClose } from './Icons.tsx';

export interface SelectOption<T extends string = string> {
    value: T;
    label: string;
    description?: string;
    disabled?: boolean;
}

export function Select<T extends string = string>({
    value,
    options,
    onChange,
    ariaLabel,
    placeholder = '—',
    disabled = false,
    size = 'md',
    className = '',
    testId,
}: {
    value: T;
    options: Array<SelectOption<T>>;
    onChange: (value: T) => void;
    ariaLabel?: string;
    placeholder?: string;
    disabled?: boolean;
    size?: 'sm' | 'md';
    className?: string;
    testId?: string;
}) {
    const listboxId = useId();
    const triggerRef = useRef<HTMLButtonElement | null>(null);
    const panelRef = useRef<HTMLDivElement | null>(null);
    const [open, setOpen] = useState(false);
    const [activeIdx, setActiveIdx] = useState(-1);
    const [coords, setCoords] = useState<{
        left: number;
        top: number;
        width: number;
        maxHeight: number;
        bottomSheet: boolean;
    }>({
        left: 0,
        top: 0,
        width: 180,
        maxHeight: 280,
        bottomSheet: false,
    });

    const selectedIndex = useMemo(
        () => options.findIndex(o => o.value === value),
        [options, value],
    );
    const selectedOption = selectedIndex >= 0 ? options[selectedIndex] : null;

    const updatePosition = useCallback(
        (closeIfOffscreen = false) => {
            const trigger = triggerRef.current;
            if (!trigger || typeof window === 'undefined') return;
            const rect = trigger.getBoundingClientRect();
            const vw = window.innerWidth;
            const vh = window.innerHeight;
            const useSheet = vw < 640 && options.length > 5;
            if (useSheet) {
                setCoords({
                    left: 0,
                    top: 0,
                    width: vw,
                    maxHeight: Math.round(vh * 0.62),
                    bottomSheet: true,
                });
                return;
            }
            if (
                closeIfOffscreen &&
                (rect.bottom < 0 || rect.top > vh || rect.right < 0 || rect.left > vw)
            ) {
                setOpen(false);
                return;
            }
            const estimatedHeight = Math.min(280, options.length * 40 + 16);
            const spaceBelow = vh - rect.bottom - 12;
            const spaceAbove = rect.top - 12;
            const placeAbove = spaceBelow < estimatedHeight && spaceAbove > spaceBelow;
            const maxHeight = Math.max(
                120,
                Math.min(280, placeAbove ? spaceAbove - 6 : spaceBelow - 6),
            );
            const desiredWidth = Math.min(vw - 16, Math.max(rect.width, 168));
            const left = Math.max(8, Math.min(vw - desiredWidth - 8, rect.left));
            const top = placeAbove
                ? Math.max(8, rect.top - Math.min(estimatedHeight, maxHeight) - 6)
                : Math.min(vh - 60, rect.bottom + 6);
            setCoords({
                left,
                top,
                width: desiredWidth,
                maxHeight,
                bottomSheet: false,
            });
        },
        [options.length],
    );

    useEffect(() => {
        if (!open) return;
        const onResize = () => updatePosition(false);
        const onScroll = (e: Event) => {
            if (e.target instanceof Node && panelRef.current?.contains(e.target)) return;
            updatePosition(true);
        };
        const onPointerDown = (e: MouseEvent | TouchEvent) => {
            const target = e.target as Node | null;
            if (!target) return;
            if (triggerRef.current?.contains(target) || panelRef.current?.contains(target)) {
                return;
            }
            setOpen(false);
        };
        const onGlobalKey = (e: globalThis.KeyboardEvent) => {
            if (e.key === 'Escape') {
                e.stopPropagation();
                setOpen(false);
                triggerRef.current?.focus();
            }
        };
        const onAndroidBack = (e: Event) => {
            if (e.defaultPrevented) return;
            e.preventDefault();
            setOpen(false);
        };
        window.addEventListener('resize', onResize);
        window.addEventListener('scroll', onScroll, true);
        document.addEventListener('mousedown', onPointerDown);
        document.addEventListener('touchstart', onPointerDown, { passive: true });
        window.addEventListener('keydown', onGlobalKey, true);
        window.addEventListener('omnireader-back', onAndroidBack, true);
        return () => {
            window.removeEventListener('resize', onResize);
            window.removeEventListener('scroll', onScroll, true);
            document.removeEventListener('mousedown', onPointerDown);
            document.removeEventListener('touchstart', onPointerDown);
            window.removeEventListener('keydown', onGlobalKey, true);
            window.removeEventListener('omnireader-back', onAndroidBack, true);
        };
    }, [open, updatePosition]);

    const openMenu = () => {
        if (disabled || options.length === 0) return;
        updatePosition();
        setActiveIdx(selectedIndex >= 0 ? selectedIndex : 0);
        setOpen(true);
    };

    const commitOption = (opt: SelectOption<T>) => {
        if (opt.disabled) return;
        onChange(opt.value);
        setOpen(false);
        triggerRef.current?.focus();
    };

    const moveActive = (delta: number) => {
        if (options.length === 0) return;
        let idx = activeIdx < 0 ? Math.max(0, selectedIndex) : activeIdx;
        for (let step = 0; step < options.length; step++) {
            idx = (idx + delta + options.length) % options.length;
            if (!options[idx]?.disabled) {
                setActiveIdx(idx);
                return;
            }
        }
    };

    const handleTriggerKeyDown = (e: KeyboardEvent<HTMLButtonElement>) => {
        if (disabled) return;
        if (e.key === 'ArrowDown') {
            e.preventDefault();
            if (!open) openMenu();
            else moveActive(1);
        } else if (e.key === 'ArrowUp') {
            e.preventDefault();
            if (!open) openMenu();
            else moveActive(-1);
        } else if (e.key === 'Home' && open) {
            e.preventDefault();
            setActiveIdx(0);
        } else if (e.key === 'End' && open) {
            e.preventDefault();
            setActiveIdx(Math.max(0, options.length - 1));
        } else if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            if (!open) {
                openMenu();
            } else if (activeIdx >= 0 && options[activeIdx]) {
                commitOption(options[activeIdx]);
            }
        } else if (e.key === 'Escape' && open) {
            e.preventDefault();
            setOpen(false);
        }
    };

    const sizeClass =
        size === 'sm'
            ? 'min-h-8 px-2.5 py-1 text-xs'
            : 'min-h-9 px-3 py-1.5 text-sm';

    return (
        <>
            <button
                ref={triggerRef}
                type="button"
                role="combobox"
                disabled={disabled}
                aria-label={ariaLabel}
                aria-haspopup="listbox"
                aria-expanded={open}
                aria-controls={open ? listboxId : undefined}
                data-testid={testId}
                data-select-value={value}
                onClick={() => (open ? setOpen(false) : openMenu())}
                onKeyDown={handleTriggerKeyDown}
                className={`inline-flex items-center justify-between gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-[var(--text-primary)] font-medium transition-colors max-w-full min-w-0 cursor-pointer hover:border-[var(--border-strong)] focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)] disabled:opacity-45 disabled:cursor-not-allowed ${sizeClass} ${className}`}
            >
                <span className="truncate min-w-0 flex-1 text-left">
                    {selectedOption?.label ?? placeholder}
                </span>
                <IconChevronDown
                    size={size === 'sm' ? 13 : 15}
                    className={`shrink-0 text-[var(--text-muted)] transition-transform duration-150 ${
                        open ? 'rotate-180 text-[var(--accent)]' : ''
                    }`}
                />
            </button>

            {open && typeof document !== 'undefined'
                ? createPortal(
                      coords.bottomSheet ? (
                          <div
                              className="fixed inset-0 z-[80] flex items-end bg-[var(--bg-overlay)] backdrop-blur-[1px]"
                              onClick={e => {
                                  if (e.target === e.currentTarget) setOpen(false);
                              }}
                          >
                              <div
                                  ref={panelRef}
                                  id={listboxId}
                                  role="listbox"
                                  aria-label={ariaLabel}
                                  data-testid={testId ? `${testId}-listbox` : undefined}
                                  className="w-full rounded-t-2xl bg-[var(--bg-surface)] border-t border-[var(--border-subtle)] shadow-[var(--shadow-float)] pb-[calc(0.75rem+var(--overlay-safe-bottom))] overflow-hidden"
                              >
                                  <div className="flex items-center justify-between px-4 py-3 border-b border-[var(--border-subtle)]">
                                      <span className="text-xs font-semibold text-[var(--text-primary)] truncate">
                                          {ariaLabel || placeholder}
                                      </span>
                                      <button
                                          type="button"
                                          onClick={() => setOpen(false)}
                                          aria-label="Close"
                                          className="p-1 rounded-lg text-[var(--text-muted)] hover:bg-[var(--bg-elevated)] cursor-pointer"
                                      >
                                          <IconClose size={15} />
                                      </button>
                                  </div>
                                  <div
                                      className="overflow-y-auto p-2 flex flex-col gap-0.5"
                                      style={{ maxHeight: coords.maxHeight }}
                                  >
                                      {options.map((opt, idx) => {
                                          const selected = opt.value === value;
                                          const active = idx === activeIdx;
                                          return (
                                              <button
                                                  key={opt.value}
                                                  type="button"
                                                  role="option"
                                                  aria-selected={selected}
                                                  disabled={opt.disabled}
                                                  data-option-value={opt.value}
                                                  onClick={() => commitOption(opt)}
                                                  onMouseEnter={() => setActiveIdx(idx)}
                                                  className={`w-full flex items-center justify-between gap-2.5 px-3 py-2.5 rounded-xl text-left text-sm transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed ${
                                                      selected
                                                          ? 'bg-[var(--accent-soft)] text-[var(--accent)] font-semibold'
                                                          : active
                                                            ? 'bg-[var(--bg-elevated)] text-[var(--text-primary)]'
                                                            : 'text-[var(--text-primary)] hover:bg-[var(--bg-elevated)]'
                                                  }`}
                                              >
                                                  <div className="min-w-0 flex-1">
                                                      <div className="truncate">{opt.label}</div>
                                                      {opt.description ? (
                                                          <div className="text-[11px] text-[var(--text-muted)] truncate mt-0.5">
                                                              {opt.description}
                                                          </div>
                                                      ) : null}
                                                  </div>
                                                  {selected ? (
                                                      <IconCheck size={15} className="shrink-0" />
                                                  ) : null}
                                              </button>
                                          );
                                      })}
                                  </div>
                              </div>
                          </div>
                      ) : (
                          <div
                              ref={panelRef}
                              id={listboxId}
                              role="listbox"
                              aria-label={ariaLabel}
                              data-testid={testId ? `${testId}-listbox` : undefined}
                              style={{
                                  position: 'fixed',
                                  left: coords.left,
                                  top: coords.top,
                                  width: coords.width,
                                  maxHeight: coords.maxHeight,
                              }}
                              className="z-[80] overflow-y-auto rounded-xl bg-[var(--bg-surface)] border border-[var(--border-strong)] p-1.5 shadow-[var(--shadow-float)] flex flex-col gap-0.5"
                          >
                              {options.map((opt, idx) => {
                                  const selected = opt.value === value;
                                  const active = idx === activeIdx;
                                  return (
                                      <button
                                          key={opt.value}
                                          type="button"
                                          role="option"
                                          aria-selected={selected}
                                          disabled={opt.disabled}
                                          data-option-value={opt.value}
                                          onClick={() => commitOption(opt)}
                                          onMouseEnter={() => setActiveIdx(idx)}
                                          className={`w-full flex items-center justify-between gap-2 px-2.5 py-2 rounded-lg text-left text-xs sm:text-sm transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed ${
                                              selected
                                                  ? 'bg-[var(--accent-soft)] text-[var(--accent)] font-semibold'
                                                  : active
                                                    ? 'bg-[var(--bg-elevated)] text-[var(--text-primary)]'
                                                    : 'text-[var(--text-primary)] hover:bg-[var(--bg-elevated)]'
                                          }`}
                                      >
                                          <div className="min-w-0 flex-1">
                                              <div className="truncate">{opt.label}</div>
                                              {opt.description ? (
                                                  <div className="text-[11px] text-[var(--text-muted)] truncate mt-0.5">
                                                      {opt.description}
                                                  </div>
                                              ) : null}
                                          </div>
                                          {selected ? (
                                              <IconCheck size={14} className="shrink-0" />
                                          ) : null}
                                      </button>
                                  );
                              })}
                          </div>
                      ),
                      document.body,
                  )
                : null}
        </>
    );
}
