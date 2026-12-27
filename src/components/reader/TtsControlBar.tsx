import { Button as IconButton } from '@crackrammer/prism-design-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useI18n } from '../../i18n/index.ts';
import {
    extractTtsSegments,
    isTtsSupported,
    pickPreferredTtsVoice,
} from '../../services/ttsService.ts';
import { getKv, setKv } from '../../storage/repositories.ts';
import type { BookPayload, TextScriptMode } from '../../types/index.ts';
import { Button } from '../ui/Button.tsx';
import {
    IconChevronDown,
    IconChevronLeft,
    IconChevronRight,
    IconClose,
    IconPause,
    IconPlay,
    IconStop,
    IconVolume,
} from '../ui/Icons.tsx';
import { Select } from '../ui/Select.tsx';

const TTS_RATES = [0.75, 1.0, 1.25, 1.5, 2.0] as const;
const TTS_PREFS_KV_KEY = 'tts_prefs_v1';

interface StoredTtsPrefs {
    rate?: number;
    voiceUri?: string;
}

export function TtsControlBar({
    open,
    immersive = false,
    payload,
    chapterIndex,
    textScript,
    convertScript,
    onExpand,
    onChapterFinished,
    onClose,
}: {
    open: boolean;
    immersive?: boolean;
    payload: BookPayload | null;
    chapterIndex: number;
    textScript: TextScriptMode;
    convertScript: (text: string) => string;
    onExpand: () => void;
    onChapterFinished?: () => boolean;
    onClose: () => void;
}) {
    const { t } = useI18n();
    const supported = isTtsSupported();
    const [voices, setVoices] = useState<SpeechSynthesisVoice[]>([]);
    const [selectedVoiceUri, setSelectedVoiceUri] = useState<string>('');
    const [rate, setRate] = useState<number>(1.0);
    const [minimized, setMinimized] = useState<boolean>(false);
    const [status, setStatus] = useState<'idle' | 'playing' | 'paused'>('idle');
    const [segmentIdx, setSegmentIdx] = useState<number>(0);
    const [trackedChapter, setTrackedChapter] = useState<number>(chapterIndex);

    useEffect(() => {
        let cancelled = false;
        void getKv<StoredTtsPrefs>(TTS_PREFS_KV_KEY)
            .then(saved => {
                if (cancelled || !saved) return;
                if (
                    typeof saved.rate === 'number' &&
                    TTS_RATES.includes(saved.rate as (typeof TTS_RATES)[number])
                ) {
                    setRate(saved.rate);
                }
                if (typeof saved.voiceUri === 'string') {
                    setSelectedVoiceUri(saved.voiceUri);
                }
            })
            .catch(() => {});
        return () => {
            cancelled = true;
        };
    }, []);

    const persistTtsPrefs = useCallback((nextRate: number, nextVoiceUri: string) => {
        void setKv<StoredTtsPrefs>(TTS_PREFS_KV_KEY, {
            rate: nextRate,
            voiceUri: nextVoiceUri,
        }).catch(() => {});
    }, []);

    if (trackedChapter !== chapterIndex) {
        setTrackedChapter(chapterIndex);
        setSegmentIdx(0);
        setStatus('idle');
    }

    const runIdRef = useRef(0);
    const pendingChapterRef = useRef<number | null>(null);
    const prevChapterRef = useRef<number>(chapterIndex);
    const onChapterFinishedRef = useRef(onChapterFinished);
    useEffect(() => {
        onChapterFinishedRef.current = onChapterFinished;
    }, [onChapterFinished]);
    const segments = useMemo(
        () => extractTtsSegments(payload, chapterIndex, convertScript),
        [payload, chapterIndex, convertScript],
    );

    useEffect(() => {
        if (!supported) return;
        const loadVoices = () => {
            const list = window.speechSynthesis.getVoices();
            setVoices(list);
        };
        loadVoices();
        window.speechSynthesis.addEventListener?.('voiceschanged', loadVoices);
        return () => {
            window.speechSynthesis.removeEventListener?.('voiceschanged', loadVoices);
        };
    }, [supported]);

    const cancelBrowserSpeech = useCallback(() => {
        runIdRef.current++;
        if (supported) {
            try {
                window.speechSynthesis.cancel();
            } catch {
                // ignore synthesis errors on teardown
            }
        }
    }, [supported]);

    const stopSpeech = useCallback(() => {
        pendingChapterRef.current = null;
        cancelBrowserSpeech();
        setStatus('idle');
    }, [cancelBrowserSpeech]);

    // Cancel browser speech cleanly on unmount
    useEffect(() => cancelBrowserSpeech, [cancelBrowserSpeech]);

    const speakFrom = useCallback(
        (startIdx: number, nextRate = rate, nextVoiceUri = selectedVoiceUri) => {
            if (!supported || segments.length === 0) return;
            const clamped = Math.max(0, Math.min(startIdx, segments.length - 1));
            const runId = ++runIdRef.current;
            try {
                window.speechSynthesis.cancel();
            } catch {
                // ignore
            }

            const chosenVoice =
                voices.find(v => v.voiceURI === nextVoiceUri) ??
                pickPreferredTtsVoice(voices, textScript, segments[clamped]);

            const enqueue = (idx: number) => {
                if (runIdRef.current !== runId) return;
                if (idx >= segments.length) {
                    pendingChapterRef.current = chapterIndex + 1;
                    if (onChapterFinishedRef.current?.()) return;
                    pendingChapterRef.current = null;
                    setStatus('idle');
                    setSegmentIdx(0);
                    return;
                }
                setSegmentIdx(idx);
                setStatus('playing');
                const utter = new SpeechSynthesisUtterance(segments[idx]);
                utter.rate = nextRate;
                if (chosenVoice) {
                    utter.voice = chosenVoice;
                    utter.lang = chosenVoice.lang;
                } else {
                    utter.lang = textScript === 'zh-Hant' ? 'zh-TW' : 'zh-CN';
                }
                utter.onend = () => {
                    if (runIdRef.current === runId) {
                        enqueue(idx + 1);
                    }
                };
                utter.onerror = () => {
                    if (runIdRef.current === runId) {
                        setStatus('idle');
                    }
                };
                window.speechSynthesis.speak(utter);
            };

            enqueue(clamped);
        },
        [supported, segments, rate, selectedVoiceUri, voices, textScript, chapterIndex],
    );

    const speakFromRef = useRef(speakFrom);
    useEffect(() => {
        speakFromRef.current = speakFrom;
    }, [speakFrom]);

    // Only the immediate chapter transition requested by this playback can resume it.
    useEffect(() => {
        if (prevChapterRef.current === chapterIndex) return;
        prevChapterRef.current = chapterIndex;
        const shouldResume = pendingChapterRef.current === chapterIndex;
        pendingChapterRef.current = null;
        cancelBrowserSpeech();
        if (!shouldResume) return;

        // Stop and manual playback both invalidate this continuation during the delay.
        const runId = runIdRef.current;
        const timer = setTimeout(() => {
            if (runIdRef.current === runId) speakFromRef.current(0);
        }, 120);
        return () => clearTimeout(timer);
    }, [chapterIndex, cancelBrowserSpeech]);

    const handleTogglePlay = () => {
        if (!supported || segments.length === 0) return;
        if (status === 'playing') {
            try {
                window.speechSynthesis.pause();
                setStatus('paused');
            } catch {
                stopSpeech();
            }
            return;
        }
        if (status === 'paused') {
            try {
                window.speechSynthesis.resume();
                setStatus('playing');
            } catch {
                speakFrom(segmentIdx);
            }
            return;
        }
        speakFrom(segmentIdx);
    };

    if (!open) return null;

    const isPdf = payload?.format === 'pdf';
    const isCollapsed = minimized || (immersive && status === 'playing');

    if (isCollapsed && supported && !isPdf && segments.length > 0) {
        return (
            <div className="flex justify-end mx-3 sm:mx-5 mb-[calc(0.75rem+var(--reader-footer-safe-bottom,0px))]">
                <div
                    data-testid="tts-mini-pill"
                    className="inline-flex items-center gap-1.5 rounded-full bg-[var(--bg-surface)]/95 backdrop-blur-md border border-[var(--border-strong)] pl-2.5 pr-1.5 py-1 shadow-[var(--shadow-float)] text-xs"
                >
                    <IconVolume size={13} className="text-[var(--accent)] shrink-0" />
                    <button
                        type="button"
                        onClick={handleTogglePlay}
                        aria-label={
                            status === 'playing' ? t('reader.ttsPause') : t('reader.ttsResume')
                        }
                        className="p-1 rounded-full text-[var(--text-primary)] hover:bg-[var(--bg-elevated)] cursor-pointer"
                    >
                        {status === 'playing' ? <IconPause size={13} /> : <IconPlay size={13} />}
                    </button>
                    <button
                        type="button"
                        onClick={() => {
                            setMinimized(false);
                            if (immersive) onExpand();
                        }}
                        aria-label={t('reader.ttsExpand')}
                        className="px-2 py-0.5 rounded-full text-[11px] font-mono tabular-nums text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)] cursor-pointer"
                    >
                        {Math.min(segments.length, segmentIdx + 1)}/{segments.length}
                    </button>
                    <IconButton
                        iconOnly
                        icon={<IconClose size={13} />}
                        onClick={() => {
                            stopSpeech();
                            setMinimized(false);
                            onClose();
                        }}
                        aria-label={t('common.close')}
                        className="p-1 rounded-full text-[var(--text-muted)] hover:bg-[var(--bg-elevated)] cursor-pointer"
                    />
                </div>
            </div>
        );
    }

    return (
        <div
            data-testid="tts-control-bar"
            className="mx-3 sm:mx-5 mb-2 rounded-2xl bg-[var(--bg-surface)] border border-[var(--border-strong)] px-3.5 py-2.5 shadow-[var(--shadow-float)] flex flex-wrap items-center justify-between gap-2.5 z-25"
        >
            {!supported ? (
                <div className="flex-1 text-xs text-[var(--text-secondary)]">
                    {t('reader.ttsUnavailable')}
                </div>
            ) : isPdf || segments.length === 0 ? (
                <div className="flex-1 text-xs text-[var(--text-secondary)]">
                    {t('reader.ttsPdfUnsupported')}
                </div>
            ) : (
                <>
                    <div className="flex flex-wrap items-center gap-1.5 min-w-0">
                        <IconVolume size={15} className="text-[var(--accent)] shrink-0" />
                        <IconButton
                            iconOnly
                            icon={<IconChevronLeft size={14} />}
                            onClick={() => speakFrom(Math.max(0, segmentIdx - 1))}
                            aria-label={t('reader.prevPage')}
                            className="p-1.5 rounded-lg text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)] cursor-pointer"
                        />
                        <Button
                            variant="plain"
                            onClick={handleTogglePlay}
                            data-testid="tts-play-pause-btn"
                            aria-label={
                                status === 'playing'
                                    ? t('reader.ttsPause')
                                    : status === 'paused'
                                      ? t('reader.ttsResume')
                                      : t('reader.ttsPlay')
                            }
                            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[var(--accent)] text-[var(--accent-fg)] text-xs font-medium cursor-pointer"
                        >
                            {status === 'playing' ? <IconPause size={13} /> : <IconPlay size={13} />}
                            <span>
                                {status === 'playing'
                                    ? t('reader.ttsPause')
                                    : status === 'paused'
                                      ? t('reader.ttsResume')
                                      : t('reader.ttsPlay')}
                            </span>
                        </Button>
                        <IconButton
                            iconOnly
                            icon={<IconStop size={13} />}
                            onClick={stopSpeech}
                            data-testid="tts-stop-btn"
                            aria-label={t('reader.ttsStop')}
                            className="p-1.5 rounded-lg text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)] cursor-pointer"
                        />
                        <IconButton
                            iconOnly
                            icon={<IconChevronRight size={14} />}
                            onClick={() => speakFrom(Math.min(segments.length - 1, segmentIdx + 1))}
                            aria-label={t('reader.nextPage')}
                            className="p-1.5 rounded-lg text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)] cursor-pointer"
                        />
                        <span className="text-[11px] font-mono text-[var(--text-muted)] ml-1 tabular-nums">
                            {t('reader.ttsProgress', {
                                cur: Math.min(segments.length, segmentIdx + 1),
                                total: segments.length,
                            })}
                        </span>
                    </div>

                    <div className="flex flex-wrap items-center gap-2">
                        <div className="flex items-center gap-1.5 text-xs text-[var(--text-secondary)]">
                            <span>{t('reader.ttsRate')}</span>
                            <Select
                                value={String(rate)}
                                ariaLabel={t('reader.ttsRate')}
                                testId="tts-rate-select"
                                size="sm"
                                onChange={val => {
                                    const nextRate = Number(val);
                                    setRate(nextRate);
                                    persistTtsPrefs(nextRate, selectedVoiceUri);
                                    if (status === 'playing') {
                                        speakFrom(segmentIdx, nextRate, selectedVoiceUri);
                                    }
                                }}
                                options={TTS_RATES.map(r => ({
                                    value: String(r),
                                    label: `${r}x`,
                                }))}
                                className="w-20"
                            />
                        </div>

                        {voices.length > 0 ? (
                            <Select
                                value={selectedVoiceUri}
                                ariaLabel={t('reader.ttsVoice')}
                                testId="tts-voice-select"
                                size="sm"
                                onChange={uri => {
                                    setSelectedVoiceUri(uri);
                                    persistTtsPrefs(rate, uri);
                                    if (status === 'playing') {
                                        speakFrom(segmentIdx, rate, uri);
                                    }
                                }}
                                options={[
                                    { value: '', label: t('reader.ttsDefaultVoice') },
                                    ...voices.map(v => ({
                                        value: v.voiceURI,
                                        label: `${v.name} (${v.lang})`,
                                    })),
                                ]}
                                className="max-w-full sm:max-w-[180px]"
                            />
                        ) : null}
                    </div>
                </>
            )}

            <div className="flex items-center gap-1 shrink-0">
                {supported && !isPdf && segments.length > 0 ? (
                    <IconButton
                        iconOnly
                        icon={<IconChevronDown size={15} />}
                        onClick={() => setMinimized(true)}
                        aria-label={t('reader.ttsMinimize')}
                        className="p-1.5 rounded-lg text-[var(--text-muted)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)] cursor-pointer shrink-0"
                    />
                ) : null}
                <IconButton
                    iconOnly
                    icon={<IconClose size={15} />}
                    onClick={() => {
                        stopSpeech();
                        setMinimized(false);
                        onClose();
                    }}
                    aria-label={t('common.close')}
                    className="p-1.5 rounded-lg text-[var(--text-muted)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)] cursor-pointer shrink-0"
                />
            </div>
        </div>
    );
}
