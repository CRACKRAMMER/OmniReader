import { Button as IconButton } from '@crackrammer/prism-design-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useI18n } from '../../i18n/index.ts';
import {
    extractTtsSegments,
    isTtsSupported,
    pickPreferredTtsVoice,
} from '../../services/ttsService.ts';
import type { BookPayload, TextScriptMode } from '../../types/index.ts';
import { Button } from '../ui/Button.tsx';
import {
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

export function TtsControlBar({
    open,
    payload,
    chapterIndex,
    textScript,
    convertScript,
    autoPlay = false,
    onChapterFinished,
    onPlayingChange,
    onClose,
}: {
    open: boolean;
    payload: BookPayload | null;
    chapterIndex: number;
    textScript: TextScriptMode;
    convertScript: (text: string) => string;
    autoPlay?: boolean;
    onChapterFinished?: () => boolean;
    onPlayingChange?: (playing: boolean) => void;
    onClose: () => void;
}) {
    const { t } = useI18n();
    const supported = isTtsSupported();
    const [voices, setVoices] = useState<SpeechSynthesisVoice[]>([]);
    const [selectedVoiceUri, setSelectedVoiceUri] = useState<string>('');
    const [rate, setRate] = useState<number>(1.0);
    const [status, setStatus] = useState<'idle' | 'playing' | 'paused'>('idle');
    const [segmentIdx, setSegmentIdx] = useState<number>(0);
    const [trackedChapter, setTrackedChapter] = useState<number>(chapterIndex);

    if (trackedChapter !== chapterIndex) {
        setTrackedChapter(chapterIndex);
        setSegmentIdx(0);
        setStatus('idle');
    }

    const runIdRef = useRef(0);
    const autoStartedChapterRef = useRef<number | null>(null);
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
        cancelBrowserSpeech();
        setStatus('idle');
    }, [cancelBrowserSpeech]);

    // Notify parent when TTS is actively speaking (so volume keys yield to system volume)
    useEffect(() => {
        onPlayingChange?.(open && status === 'playing');
        return () => onPlayingChange?.(false);
    }, [open, status, onPlayingChange]);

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
                    if (onChapterFinishedRef.current?.()) {
                        return;
                    }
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
        [supported, segments, rate, selectedVoiceUri, voices, textScript],
    );

    const speakFromRef = useRef(speakFrom);
    useEffect(() => {
        speakFromRef.current = speakFrom;
    }, [speakFrom]);

    // Cancel active browser speech when chapter changes while preserving rate & voice
    useEffect(() => {
        if (prevChapterRef.current === chapterIndex) return;
        prevChapterRef.current = chapterIndex;
        autoStartedChapterRef.current = null;
        cancelBrowserSpeech();
    }, [chapterIndex, cancelBrowserSpeech]);

    // Auto-start playback when seamlessly advancing from previous chapter
    // Uses speakFromRef so async browser voiceschanged updates never cancel the timer.
    useEffect(() => {
        if (
            !open ||
            !autoPlay ||
            autoStartedChapterRef.current === chapterIndex ||
            !supported ||
            segments.length === 0
        ) {
            return;
        }
        const timer = setTimeout(() => {
            autoStartedChapterRef.current = chapterIndex;
            speakFromRef.current(0);
        }, 120);
        return () => clearTimeout(timer);
    }, [open, autoPlay, chapterIndex, supported, segments.length]);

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

            <IconButton
                iconOnly
                icon={<IconClose size={15} />}
                onClick={() => {
                    stopSpeech();
                    onClose();
                }}
                aria-label={t('common.close')}
                className="p-1.5 rounded-lg text-[var(--text-muted)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)] cursor-pointer shrink-0"
            />
        </div>
    );
}
