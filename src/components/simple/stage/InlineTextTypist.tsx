import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import {
  applyTypistBackspace,
  applyTypistChar,
  applyTypistText,
  createTypistState,
  createTypistStateFromBuffer,
  formatWrongTailDisplay,
  serializeTypistBuffer,
  type InlineTypistState,
} from "@/lib/simple/inline-typist";
import { computeTypingMetrics } from "@/lib/simple/typing-matcher";
import { useKeyboardLanguage } from "@/lib/simple/useKeyboardLanguage";

const PROXY_SENTINEL = "\u200B";

export interface TypistMetricsSnapshot {
  correctKeystrokes: number;
  totalKeystrokes: number;
  errorCount: number;
  elapsedMs: number;
  buffer: string;
  isComplete: boolean;
}

export interface TypistMetricsBus {
  getSnapshot: () => TypistMetricsSnapshot;
  publish: (snapshot: TypistMetricsSnapshot) => void;
  subscribe: (listener: () => void) => () => void;
}

export function createTypistMetricsBus(
  initial: Partial<TypistMetricsSnapshot> = {},
): TypistMetricsBus {
  let snapshot: TypistMetricsSnapshot = {
    correctKeystrokes: initial.correctKeystrokes ?? 0,
    totalKeystrokes: initial.totalKeystrokes ?? 0,
    errorCount: initial.errorCount ?? 0,
    elapsedMs: initial.elapsedMs ?? 0,
    buffer: initial.buffer ?? "",
    isComplete: initial.isComplete ?? false,
  };
  const listeners = new Set<() => void>();
  return {
    getSnapshot: () => snapshot,
    publish: (next) => {
      snapshot = next;
      for (const l of listeners) l();
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

export const LiveTypistAccuracyPill = memo(function LiveTypistAccuracyPill({
  bus,
  baseCorrectChars,
  baseTotalKeystrokes,
  baseElapsedMs,
  labelPrefix,
}: {
  bus: TypistMetricsBus;
  baseCorrectChars: number;
  baseTotalKeystrokes: number;
  baseElapsedMs: number;
  labelPrefix: string;
}) {
  const snap = useSyncExternalStore(bus.subscribe, bus.getSnapshot, bus.getSnapshot);
  const { accuracyPct } = computeTypingMetrics({
    correctChars: baseCorrectChars + snap.correctKeystrokes,
    totalKeystrokes: baseTotalKeystrokes + snap.totalKeystrokes,
    elapsedMs: baseElapsedMs + snap.elapsedMs,
  });

  return (
    <span className="dh-simple-tabular rounded-full border border-[#2b2728] bg-[#1b1819] px-3.5 py-1.5 text-xs font-semibold text-[#f4f1f0]">
      {labelPrefix} · <span className="text-[#2fd37a]">{accuracyPct}%</span>
    </span>
  );
});

const TypistCharSpan = memo(function TypistCharSpan({
  ch,
  status,
  pendingClassName = "text-[#5d5658]",
  overrideTextColorClassName,
}: {
  ch: string;
  status: "matched" | "pending";
  pendingClassName?: string;
  overrideTextColorClassName?: string | undefined;
}) {
  const colorCls = overrideTextColorClassName
    ? overrideTextColorClassName
    : status === "matched"
      ? "text-[#2fd37a]"
      : pendingClassName;
  return <span className={colorCls}>{ch}</span>;
});

const NON_TYPING_KEYS = new Set([
  "ArrowLeft",
  "ArrowRight",
  "ArrowUp",
  "ArrowDown",
  "Tab",
  "Escape",
  "Shift",
  "Control",
  "Alt",
  "Meta",
  "CapsLock",
  "NumLock",
  "ScrollLock",
  "Home",
  "End",
  "PageUp",
  "PageDown",
  "Insert",
  "Delete",
  "Dead",
  "Process",
  "Unidentified",
  "F1",
  "F2",
  "F3",
  "F4",
  "F5",
  "F6",
  "F7",
  "F8",
  "F9",
  "F10",
  "F11",
  "F12",
]);

function isOtherEditableElement(el: Element | null, proxyInput: HTMLInputElement | null): boolean {
  if (!el) return false;
  if (proxyInput && el === proxyInput) return false;
  const tag = el.tagName.toUpperCase();
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  if (el instanceof HTMLElement && el.isContentEditable) return true;
  if (el.closest?.('[role="textbox"]')) return true;
  return false;
}

export interface InlineTextTypistProps {
  targetText: string;
  initialBuffer?: string;
  lenientPunctuation?: boolean;
  active?: boolean;
  modalOpen?: boolean;
  autoAdvanceDelayMs?: number;
  align?: "center" | "left";
  textClassName?: string;
  pendingClassName?: string | undefined;
  overrideTextColorClassName?: string | undefined;
  ariaLabel?: string;
  resetKey?: string | number;
  focusSignal?: number;
  metricsBus?: TypistMetricsBus;
  hideCaretWhenComplete?: boolean;
  manualAdvanceOnEnter?: boolean;
  showTouchHint?: boolean;
  dir?: "ltr" | "rtl";
  onDirtyChange?: (inProgress: boolean) => void;
  onFirstWrongChar?: (info: { matchedLength: number; wrongChar: string; target: string }) => void;
  onWrongKeyDetail?: (info: { expectedChar: string; wrongChar: string; word: string }) => void;
  onActivity?: () => void;
  onComplete?: (stats: TypistMetricsSnapshot) => void;
  onEnterWhenComplete?: () => void;
}

export function InlineTextTypist({
  targetText,
  initialBuffer = "",
  lenientPunctuation = true,
  active = true,
  modalOpen = false,
  autoAdvanceDelayMs = 500,
  align = "center",
  textClassName = "text-[clamp(28px,4vw,66px)] font-extrabold leading-[1.22] tracking-tight",
  pendingClassName = "text-[#5d5658]",
  overrideTextColorClassName,
  ariaLabel = "Type directly on the text",
  resetKey,
  focusSignal = 0,
  metricsBus,
  hideCaretWhenComplete = false,
  manualAdvanceOnEnter = false,
  showTouchHint = true,
  dir = "ltr",
  onDirtyChange,
  onFirstWrongChar,
  onWrongKeyDetail,
  onActivity,
  onComplete,
  onEnterWhenComplete,
}: InlineTextTypistProps) {
  const [state, setState] = useState<InlineTypistState>(() =>
    createTypistStateFromBuffer(targetText, initialBuffer, { lenientPunctuation }),
  );
  const [shakeActive, setShakeActive] = useState(false);
  const [proxyFocused, setProxyFocused] = useState(false);
  const { isEnglishLatin } = useKeyboardLanguage({ enabled: active && !modalOpen });

  const hiddenInputRef = useRef<HTMLInputElement | null>(null);
  const stateRef = useRef<InlineTypistState>(state);
  stateRef.current = state;

  const isComposingRef = useRef(false);
  const handledDeleteBeforeInputRef = useRef(false);
  const startTimeRef = useRef<number | null>(null);
  const completeScheduledRef = useRef(false);
  const completeFiredRef = useRef(false);
  const advanceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const shakeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const prevDirtyRef = useRef(false);
  const mountedRef = useRef(true);

  const callbacksRef = useRef({
    onDirtyChange,
    onFirstWrongChar,
    onWrongKeyDetail,
    onActivity,
    onComplete,
    onEnterWhenComplete,
  });
  callbacksRef.current = {
    onDirtyChange,
    onFirstWrongChar,
    onWrongKeyDetail,
    onActivity,
    onComplete,
    onEnterWhenComplete,
  };

  const resetSentinelInput = useCallback(() => {
    const el = hiddenInputRef.current;
    if (!el) return;
    if (el.value !== PROXY_SENTINEL) {
      el.value = PROXY_SENTINEL;
    }
    try {
      el.setSelectionRange(1, 1);
    } catch {
      // Ignore in non-supporting environments
    }
  }, []);

  // Re-initialize cleanly when target or resetKey changes
  useEffect(() => {
    if (advanceTimerRef.current) {
      clearTimeout(advanceTimerRef.current);
      advanceTimerRef.current = null;
    }
    completeScheduledRef.current = false;
    completeFiredRef.current = false;
    startTimeRef.current = null;
    const fresh = createTypistStateFromBuffer(targetText, initialBuffer, { lenientPunctuation });
    stateRef.current = fresh;
    setState(fresh);
    setShakeActive(false);

    const dirty = (fresh.matchedLength > 0 || fresh.wrongTail.length > 0) && !fresh.isComplete;
    if (prevDirtyRef.current !== dirty) {
      prevDirtyRef.current = dirty;
      callbacksRef.current.onDirtyChange?.(dirty);
    }

    metricsBus?.publish({
      correctKeystrokes: fresh.correctKeystrokes,
      totalKeystrokes: fresh.totalKeystrokes,
      errorCount: fresh.errorCount,
      elapsedMs: 0,
      buffer: serializeTypistBuffer(fresh),
      isComplete: fresh.isComplete,
    });
    resetSentinelInput();
  }, [targetText, resetKey]); // eslint-disable-line react-hooks/exhaustive-deps

  // Re-evaluate leniency toggle in-place without losing buffer
  useEffect(() => {
    setState((prev) => {
      if (prev.lenient === lenientPunctuation) return prev;
      const buf = serializeTypistBuffer(prev);
      const next = createTypistStateFromBuffer(prev.target, buf, { lenientPunctuation });
      const merged: InlineTypistState = {
        ...next,
        totalKeystrokes: prev.totalKeystrokes,
        correctKeystrokes: prev.correctKeystrokes,
        errorCount: prev.errorCount,
        shakeNonce: prev.shakeNonce,
      };
      stateRef.current = merged;
      return merged;
    });
  }, [lenientPunctuation]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (advanceTimerRef.current) clearTimeout(advanceTimerRef.current);
      if (shakeTimerRef.current) clearTimeout(shakeTimerRef.current);
    };
  }, []);

  const focusProxyInput = useCallback(() => {
    if (!active || modalOpen) return;
    const el = hiddenInputRef.current;
    if (!el) return;
    resetSentinelInput();
    try {
      el.focus({ preventScroll: true });
    } catch {
      el.focus();
    }
  }, [active, modalOpen, resetSentinelInput]);

  useEffect(() => {
    if (active && !modalOpen) {
      focusProxyInput();
    }
  }, [active, modalOpen, targetText, resetKey, focusSignal, focusProxyInput]);

  const triggerWrongShake = useCallback(() => {
    setShakeActive(false);
    queueMicrotask(() => {
      if (mountedRef.current) {
        setShakeActive(true);
      }
    });
    if (shakeTimerRef.current) clearTimeout(shakeTimerRef.current);
    shakeTimerRef.current = setTimeout(() => {
      if (mountedRef.current) {
        setShakeActive(false);
      }
      shakeTimerRef.current = null;
    }, 220);
  }, []);

  const commitState = useCallback(
    (next: InlineTypistState, prev: InlineTypistState) => {
      stateRef.current = next;
      setState(next);

      const elapsedMs =
        startTimeRef.current !== null ? Math.max(0, Date.now() - startTimeRef.current) : 0;

      metricsBus?.publish({
        correctKeystrokes: next.correctKeystrokes,
        totalKeystrokes: next.totalKeystrokes,
        errorCount: next.errorCount,
        elapsedMs,
        buffer: serializeTypistBuffer(next),
        isComplete: next.isComplete,
      });

      const nextDirty = (next.matchedLength > 0 || next.wrongTail.length > 0) && !next.isComplete;
      if (prevDirtyRef.current !== nextDirty) {
        prevDirtyRef.current = nextDirty;
        callbacksRef.current.onDirtyChange?.(nextDirty);
      }

      if (next.isComplete && !prev.isComplete && !completeScheduledRef.current) {
        completeScheduledRef.current = true;
        const snapshot: TypistMetricsSnapshot = {
          correctKeystrokes: next.correctKeystrokes,
          totalKeystrokes: next.totalKeystrokes,
          errorCount: next.errorCount,
          elapsedMs,
          buffer: serializeTypistBuffer(next),
          isComplete: true,
        };
        if (manualAdvanceOnEnter || autoAdvanceDelayMs <= 0) {
          completeFiredRef.current = true;
          callbacksRef.current.onComplete?.(snapshot);
        } else {
          if (advanceTimerRef.current) clearTimeout(advanceTimerRef.current);
          advanceTimerRef.current = setTimeout(() => {
            advanceTimerRef.current = null;
            if (!completeFiredRef.current) {
              completeFiredRef.current = true;
              callbacksRef.current.onComplete?.(snapshot);
            }
          }, autoAdvanceDelayMs);
        }
      } else if (!next.isComplete && prev.isComplete) {
        completeScheduledRef.current = false;
        completeFiredRef.current = false;
        if (advanceTimerRef.current) {
          clearTimeout(advanceTimerRef.current);
          advanceTimerRef.current = null;
        }
      }
    },
    [autoAdvanceDelayMs, manualAdvanceOnEnter, metricsBus],
  );

  const handleSingleChar = useCallback(
    (ch: string) => {
      if (startTimeRef.current === null) {
        startTimeRef.current = Date.now();
      }
      callbacksRef.current.onActivity?.();
      const prev = stateRef.current;
      const res = applyTypistChar(prev, ch);
      if (res.event === "non_english") {
        return;
      }
      if (res.event === "first_wrong" || res.event === "continued_wrong") {
        const tokenIdx = prev.target.slice(0, prev.matchedLength).split(/\s+/).length - 1;
        const rawWord = prev.target.split(/\s+/)[tokenIdx] ?? prev.target;
        const cleanWord = rawWord.toLowerCase().replace(/[^a-z']/g, "") || rawWord;
        callbacksRef.current.onWrongKeyDetail?.({
          expectedChar: prev.target[prev.matchedLength] ?? "?",
          wrongChar: ch,
          word: cleanWord,
        });
      }
      if (res.event === "first_wrong") {
        triggerWrongShake();
        callbacksRef.current.onFirstWrongChar?.({
          matchedLength: prev.matchedLength,
          wrongChar: ch,
          target: prev.target,
        });
      }
      if (res.state !== prev) {
        commitState(res.state, prev);
      }
    },
    [commitState, triggerWrongShake],
  );

  const handleInsertedString = useCallback(
    (text: string) => {
      if (!text) return;
      if (startTimeRef.current === null) {
        startTimeRef.current = Date.now();
      }
      callbacksRef.current.onActivity?.();
      const prev = stateRef.current;
      const { state: next, sawFirstWrong } = applyTypistText(prev, text);
      if (sawFirstWrong || next.errorCount > prev.errorCount) {
        const tokenIdx = prev.target.slice(0, prev.matchedLength).split(/\s+/).length - 1;
        const rawWord = prev.target.split(/\s+/)[tokenIdx] ?? prev.target;
        const cleanWord = rawWord.toLowerCase().replace(/[^a-z']/g, "") || rawWord;
        callbacksRef.current.onWrongKeyDetail?.({
          expectedChar: prev.target[prev.matchedLength] ?? "?",
          wrongChar: next.wrongTail[0] ?? text[0] ?? "?",
          word: cleanWord,
        });
      }
      if (sawFirstWrong) {
        triggerWrongShake();
        callbacksRef.current.onFirstWrongChar?.({
          matchedLength: prev.matchedLength,
          wrongChar: next.wrongTail[0] ?? text[0] ?? "",
          target: prev.target,
        });
      }
      if (next !== prev) {
        commitState(next, prev);
      }
    },
    [commitState, triggerWrongShake],
  );

  const handleBackspace = useCallback(() => {
    callbacksRef.current.onActivity?.();
    const prev = stateRef.current;
    const next = applyTypistBackspace(prev);
    if (next !== prev) {
      commitState(next, prev);
    }
  }, [commitState]);

  const handleEnter = useCallback(() => {
    const curr = stateRef.current;
    if (!curr.isComplete) return;
    if (advanceTimerRef.current) {
      clearTimeout(advanceTimerRef.current);
      advanceTimerRef.current = null;
    }
    const elapsedMs =
      startTimeRef.current !== null ? Math.max(0, Date.now() - startTimeRef.current) : 0;
    const snapshot: TypistMetricsSnapshot = {
      correctKeystrokes: curr.correctKeystrokes,
      totalKeystrokes: curr.totalKeystrokes,
      errorCount: curr.errorCount,
      elapsedMs,
      buffer: serializeTypistBuffer(curr),
      isComplete: true,
    };
    if (!completeFiredRef.current) {
      completeFiredRef.current = true;
      completeScheduledRef.current = true;
      callbacksRef.current.onComplete?.(snapshot);
    } else if (callbacksRef.current.onEnterWhenComplete) {
      callbacksRef.current.onEnterWhenComplete();
    } else {
      callbacksRef.current.onComplete?.(snapshot);
    }
  }, []);

  // Window-level desktop keydown listener (active immediately without needing a click)
  useEffect(() => {
    if (!active || modalOpen || typeof window === "undefined") return;

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.ctrlKey || event.altKey || event.metaKey) return;
      if (event.isComposing || NON_TYPING_KEYS.has(event.key)) return;

      const activeEl = typeof document !== "undefined" ? document.activeElement : null;
      if (isOtherEditableElement(activeEl, hiddenInputRef.current)) return;

      if (event.key === "Enter") {
        if (stateRef.current.isComplete) {
          event.preventDefault();
          handleEnter();
        }
        return;
      }

      if (event.key === "Backspace") {
        event.preventDefault();
        handleBackspace();
        return;
      }

      // Single printable key (includes English Space/letters/digits/punct OR Arabic/other keys)
      if (Array.from(event.key).length === 1) {
        event.preventDefault();
        handleSingleChar(event.key);
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [active, modalOpen, handleBackspace, handleEnter, handleSingleChar]);

  useLayoutEffect(() => {
    resetSentinelInput();
  }, [state.matchedLength, state.wrongTail.length, resetSentinelInput]);

  const chars = useMemo(() => Array.from(state.target), [state.target]);
  const wrongDisplay = useMemo(() => formatWrongTailDisplay(state.wrongTail), [state.wrongTail]);

  // Fallback helper for unused-import cleanliness if createTypistState is imported cleanly
  void createTypistState;

  return (
    <div
      role="region"
      aria-label={ariaLabel}
      onClick={focusProxyInput}
      className={`relative flex w-full cursor-text flex-col ${
        align === "center" ? "items-center text-center" : "items-start text-left"
      } gap-3`}
    >
      {/* Single visually hidden proxy input for phone/tablet virtual keyboards */}
      <input
        ref={hiddenInputRef}
        type="text"
        aria-hidden="true"
        tabIndex={-1}
        data-dh-typist-proxy="true"
        defaultValue={PROXY_SENTINEL}
        autoCapitalize="off"
        autoCorrect="off"
        autoComplete="off"
        spellCheck={false}
        inputMode="text"
        enterKeyHint="next"
        style={{
          opacity: 0,
          width: "1px",
          height: "1px",
          position: "absolute",
          left: 0,
          top: 0,
          pointerEvents: "none",
        }}
        onFocus={() => {
          setProxyFocused(true);
          resetSentinelInput();
        }}
        onBlur={() => setProxyFocused(false)}
        onCompositionStart={() => {
          isComposingRef.current = true;
        }}
        onCompositionEnd={(e) => {
          isComposingRef.current = false;
          const raw = e.currentTarget.value.replaceAll(PROXY_SENTINEL, "");
          resetSentinelInput();
          if (raw.length > 0) {
            handleInsertedString(raw);
          }
        }}
        onBeforeInput={(e) => {
          if (isComposingRef.current) return;
          const nativeEv = e.nativeEvent as InputEvent;
          if (nativeEv.inputType === "deleteContentBackward") {
            e.preventDefault();
            handledDeleteBeforeInputRef.current = true;
            handleBackspace();
            resetSentinelInput();
            queueMicrotask(() => {
              handledDeleteBeforeInputRef.current = false;
            });
          } else if (nativeEv.inputType === "insertLineBreak") {
            e.preventDefault();
            handleEnter();
          }
        }}
        onInput={(e) => {
          if (isComposingRef.current) return;
          const raw = e.currentTarget.value;
          const cleaned = raw.replaceAll(PROXY_SENTINEL, "");
          resetSentinelInput();

          if (!raw.includes(PROXY_SENTINEL) && cleaned.length === 0) {
            if (!handledDeleteBeforeInputRef.current) {
              handleBackspace();
            }
            return;
          }

          if (cleaned.length > 0) {
            handleInsertedString(cleaned);
          }
        }}
      />

      {/* Text rendered inline: green matched + red wrong tail + blinking caret + muted pending */}
      <div
        dir={dir}
        className={`w-full max-w-full select-none whitespace-pre-wrap break-words [overflow-wrap:anywhere] ${textClassName} ${
          shakeActive ? "dh-wrong-shake" : ""
        }`}
      >
        {chars.slice(0, state.matchedLength).map((ch, idx) => (
          <TypistCharSpan
            key={idx}
            ch={ch}
            status="matched"
            pendingClassName={pendingClassName}
            overrideTextColorClassName={overrideTextColorClassName}
          />
        ))}

        {wrongDisplay.totalWrongChars > 0 && !overrideTextColorClassName && (
          <span
            data-testid="typist-wrong-tail"
            className="max-w-full break-all [overflow-wrap:anywhere] rounded-sm bg-[#ff5d5d]/15 text-[#ff5d5d] underline decoration-[#ff5d5d] decoration-2 underline-offset-4"
          >
            {wrongDisplay.overflowCount > 0 && (
              <span
                data-testid="typist-wrong-overflow"
                className="mr-1.5 inline-block rounded-full border border-[#ff5d5d]/60 bg-[#ff5d5d]/20 px-2 py-0.5 align-middle text-xs font-extrabold text-[#ff5d5d]"
              >
                +{wrongDisplay.overflowCount}
              </span>
            )}
            <span>{wrongDisplay.visibleText}</span>
          </span>
        )}

        {active && !(hideCaretWhenComplete && state.isComplete) && (
          <span
            aria-hidden="true"
            data-testid="typist-caret"
            data-keyboard-lang={isEnglishLatin ? "en" : "non-en"}
            className={`dh-caret-blink ${isEnglishLatin ? "bg-[#2fd37a]" : "bg-[#ff9f43]"}`}
          />
        )}

        {chars.slice(state.matchedLength).map((ch, relIdx) => {
          const idx = state.matchedLength + relIdx;
          return (
            <TypistCharSpan
              key={idx}
              ch={ch}
              status="pending"
              pendingClassName={pendingClassName}
              overrideTextColorClassName={overrideTextColorClassName}
            />
          );
        })}
      </div>

      {/* Touch-only keyboard hint, hidden automatically once focused or on desktop */}
      {showTouchHint && active && !proxyFocused && !state.isComplete && (
        <p className="dh-touch-only text-xs font-medium text-[#a8a2a3]">
          Tap the text to open the keyboard
        </p>
      )}
    </div>
  );
}
