import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { StageStepResume, StoryPart } from "@/lib/simple/schemas";
import { computeTypingMetrics } from "@/lib/simple/typing-matcher";
import { createPhraseSpeaker, type PhraseSpeaker } from "@/lib/simple/phrase-speaker";
import { REDUCED_MOTION_FADE_MS, resolveIsReducedMotion } from "@/lib/simple/motion";
import { flushActivityQueueSync, logActivity } from "@/lib/simple/activity/logger";
import { useSimpleStoreActions, useSimpleStoreSelector } from "@/lib/simple/store/useSimpleStore";
import { UI_STRINGS, pickUi, type UiLang } from "@/content/simple/ui-strings";
import { useRegisterSessionFooter } from "@/components/simple/SessionWorkspaceContext";
import { StoryCoverCard } from "@/components/simple/stage/StoryCoverCard";
import {
  InlineTextTypist,
  type TypistMetricsSnapshot,
} from "@/components/simple/stage/InlineTextTypist";

const WRITE_TRANSITION_DURATION_MS = 450;

interface WriteTransitionState {
  id: number;
  outgoingIndex: number;
  outgoingText: string;
  outgoingMatchedLen: number;
  outgoingCompleted: boolean;
  incomingIndex: number;
}

export interface StageStep5WriteProps {
  story: StoryPart;
  audioSpeed?: number;
  uiLang?: UiLang;
  initialSentenceIndex?: number;
  initialCompletedIndices?: readonly number[];
  sessionPaused?: boolean;
  phraseSpeaker?: PhraseSpeaker;
  onRecordMetrics: (metrics: {
    accuracyPct: number;
    wpm: number;
    missedWords: string[];
    missedSentences: string[];
  }) => void;
  onProgressReport?: (
    itemIndex: number,
    itemTotal: number,
    patch?: Partial<StageStepResume>,
  ) => void;
  onBackStep?: () => void;
  onCompleteStep: () => void;
}

export function StageStep5Write({
  story,
  audioSpeed = 1,
  uiLang = "en",
  initialSentenceIndex = 0,
  initialCompletedIndices = [],
  sessionPaused = false,
  phraseSpeaker: injectedSpeaker,
  onRecordMetrics,
  onProgressReport,
  onBackStep,
  onCompleteStep,
}: StageStep5WriteProps) {
  const sentences = useMemo(
    () =>
      story.sentences.length > 0
        ? story.sentences
        : [{ text: story.title, startMs: null, endMs: null, newWords: [], arabic: null }],
    [story.sentences, story.title],
  );

  const clampSentenceIndex = useCallback(
    (idx: number) => Math.max(0, Math.min(sentences.length - 1, idx)),
    [sentences.length],
  );

  const [activeIndex, setActiveIndex] = useState(() => clampSentenceIndex(initialSentenceIndex));
  const [displayedIndex, setDisplayedIndex] = useState(() =>
    clampSentenceIndex(initialSentenceIndex),
  );
  const [transition, setTransition] = useState<WriteTransitionState | null>(null);
  const [isTypingMidPhrase, setIsTypingMidPhrase] = useState(false);
  const [currentPhraseComplete, setCurrentPhraseComplete] = useState(false);
  const [completedIndices, setCompletedIndices] = useState<number[]>(() => [
    ...initialCompletedIndices,
  ]);

  const [correctChars, setCorrectChars] = useState(0);
  const [totalKeystrokes, setTotalKeystrokes] = useState(0);
  const [typingElapsedMs, setTypingElapsedMs] = useState(0);
  const [missedWords, setMissedWords] = useState<string[]>([]);
  const [missedSentences, setMissedSentences] = useState<string[]>([]);

  const rootRef = useRef<HTMLDivElement | null>(null);
  const transitionTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const transitionIdRef = useRef(0);
  const transitionRef = useRef<WriteTransitionState | null>(null);
  transitionRef.current = transition;

  const mountedRef = useRef(true);
  const currentPhraseStatsRef = useRef<TypistMetricsSnapshot | null>(null);
  const loggedSentenceActivityRef = useRef<Set<number>>(new Set());
  const recordedWrongSentenceRef = useRef<Set<string>>(new Set());
  const motionSetting = useSimpleStoreSelector((s) => s.settings.motion);
  const { recordMistake } = useSimpleStoreActions();

  const ownedSpeakerRef = useRef<PhraseSpeaker | null>(null);
  const getSpeaker = useCallback((): PhraseSpeaker => {
    if (injectedSpeaker) return injectedSpeaker;
    if (!ownedSpeakerRef.current) {
      ownedSpeakerRef.current = createPhraseSpeaker();
    }
    return ownedSpeakerRef.current;
  }, [injectedSpeaker]);

  const speakerRef = useRef<PhraseSpeaker | null>(null);
  speakerRef.current = getSpeaker();

  const audioSpeedRef = useRef(audioSpeed);
  audioSpeedRef.current = audioSpeed;
  const sessionPausedRef = useRef(sessionPaused);
  sessionPausedRef.current = sessionPaused;

  const speakSentenceAtIndex = useCallback(
    (idx: number) => {
      if (sessionPausedRef.current) return;
      const item = sentences[idx];
      if (!item) return;
      getSpeaker().speak({
        text: item.text,
        startMs: item.startMs,
        endMs: item.endMs,
        audioUrl: story.audioUrl,
        rate: audioSpeedRef.current,
      });
    },
    [getSpeaker, sentences, story.audioUrl],
  );

  // Initial mount phrase audio & unmount cleanup (StrictMode-safe)
  useEffect(() => {
    mountedRef.current = true;
    const spk = getSpeaker();
    speakerRef.current = spk;
    if (!sessionPausedRef.current) {
      speakSentenceAtIndex(activeIndex);
    }
    return () => {
      mountedRef.current = false;
      if (transitionTimerRef.current !== null) {
        clearTimeout(transitionTimerRef.current);
        transitionTimerRef.current = null;
      }
      spk.cancel();
      if (!injectedSpeaker && ownedSpeakerRef.current) {
        ownedSpeakerRef.current.destroy();
        ownedSpeakerRef.current = null;
      }
      flushActivityQueueSync();
    };
    // Run once on mount for the initial sentence
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [getSpeaker, injectedSpeaker]);

  // Cancel active speaker whenever session pauses
  useEffect(() => {
    if (sessionPaused) {
      speakerRef.current?.cancel();
    }
  }, [sessionPaused]);

  const { accuracyPct, wpm } = useMemo(
    () =>
      computeTypingMetrics({
        correctChars,
        totalKeystrokes,
        elapsedMs: typingElapsedMs,
      }),
    [correctChars, totalKeystrokes, typingElapsedMs],
  );

  const onRecordMetricsRef = useRef(onRecordMetrics);
  onRecordMetricsRef.current = onRecordMetrics;
  useEffect(() => {
    onRecordMetricsRef.current({
      accuracyPct,
      wpm,
      missedWords,
      missedSentences,
    });
  }, [accuracyPct, wpm, missedWords, missedSentences]);

  const onProgressReportRef = useRef(onProgressReport);
  onProgressReportRef.current = onProgressReport;
  useEffect(() => {
    onProgressReportRef.current?.(displayedIndex + 1, sentences.length, {
      writeSentenceIndex: displayedIndex,
      completedWriteIndices: completedIndices,
    });
  }, [displayedIndex, sentences.length, completedIndices]);

  const isReducedMotionActive = useCallback(() => {
    return resolveIsReducedMotion({
      motion: motionSetting,
      element: rootRef.current,
    });
  }, [motionSetting]);

  const startSentenceTransition = useCallback(
    (fromIndex: number, toIndex: number) => {
      if (transitionRef.current) return;
      const safeTo = clampSentenceIndex(toIndex);
      if (safeTo === fromIndex) return;

      speakerRef.current?.cancel();

      const outgoingSentence = sentences[fromIndex]?.text ?? "";
      const snap = currentPhraseStatsRef.current;
      const outgoingCompleted = Boolean(snap?.isComplete);
      const outgoingMatchedLen = outgoingCompleted ? Array.from(outgoingSentence).length : 0;

      const nextTransitionId = transitionIdRef.current + 1;
      transitionIdRef.current = nextTransitionId;

      currentPhraseStatsRef.current = null;
      setIsTypingMidPhrase(false);
      setCurrentPhraseComplete(false);
      setActiveIndex(safeTo);
      setTransition({
        id: nextTransitionId,
        outgoingIndex: fromIndex,
        outgoingText: outgoingSentence,
        outgoingMatchedLen,
        outgoingCompleted,
        incomingIndex: safeTo,
      });

      // Speak whole incoming sentence once right as entry transition starts
      speakSentenceAtIndex(safeTo);

      const durationMs = isReducedMotionActive()
        ? REDUCED_MOTION_FADE_MS
        : WRITE_TRANSITION_DURATION_MS;

      if (transitionTimerRef.current !== null) {
        clearTimeout(transitionTimerRef.current);
      }
      transitionTimerRef.current = setTimeout(() => {
        transitionTimerRef.current = null;
        if (!mountedRef.current || transitionIdRef.current !== nextTransitionId) return;
        setDisplayedIndex(safeTo);
        setTransition(null);
      }, durationMs);
    },
    [clampSentenceIndex, isReducedMotionActive, sentences, speakSentenceAtIndex],
  );

  const handleFirstWrongChar = useCallback(
    ({
      matchedLength,
      wrongChar,
      target,
    }: {
      matchedLength: number;
      wrongChar: string;
      target: string;
    }) => {
      const tokenIdx = target.slice(0, matchedLength).split(/\s+/).length - 1;
      const errWord = target
        .split(/\s+/)
        [tokenIdx]?.toLowerCase()
        .replace(/[^a-z']/g, "");
      if (errWord) {
        setMissedWords((prev) => (prev.includes(errWord) ? prev : [...prev, errWord]));
      }
      setMissedSentences((prev) => (prev.includes(target) ? prev : [...prev, target]));

      const key = target.trim().toLowerCase();
      if (!recordedWrongSentenceRef.current.has(key)) {
        recordedWrongSentenceRef.current.add(key);
        const shownAnswer = errWord ? `${errWord} (mistyped '${wrongChar}')` : wrongChar;
        void recordMistake({
          kind: "typing",
          prompt: `Type: "${target}"`,
          userAnswer: shownAnswer,
          correctAnswer: target,
          whyWrong: `Check the spelling of "${errWord || target}" letter by letter.`,
          whyRight: "Match every letter of the sentence.",
          why: `Check the spelling of "${errWord || target}" letter by letter.`,
          tip: "Listen to the sentence and match each letter.",
          ruleId: null,
          wordId: null,
          word: errWord || null,
          stageId: story.id,
          sourceLabel: `Stage ${story.partNumber} · Step 5 · Write`,
          itemSnapshot: {
            exerciseType: "typing",
            prompt: `Type: "${target}"`,
            options: [],
            correctAnswer: target,
            sentence: target,
            audioText: target,
            ...(errWord ? { word: errWord } : {}),
          },
        });
      }
    },
    [recordMistake, story.id, story.partNumber],
  );

  const currentSentence = sentences[activeIndex] ?? sentences[0]!;

  const handlePhraseComplete = useCallback(
    (stats: TypistMetricsSnapshot) => {
      currentPhraseStatsRef.current = stats;
      setCurrentPhraseComplete(true);
      setIsTypingMidPhrase(false);
      setCompletedIndices((prev) => (prev.includes(activeIndex) ? prev : [...prev, activeIndex]));

      if (!loggedSentenceActivityRef.current.has(activeIndex)) {
        loggedSentenceActivityRef.current.add(activeIndex);
        const phraseMetrics = computeTypingMetrics({
          correctChars: stats.correctKeystrokes,
          totalKeystrokes: stats.totalKeystrokes,
          elapsedMs: stats.elapsedMs,
        });
        logActivity({
          type: "typing_phrase",
          area: "typing",
          stageId: story.id,
          step: 5,
          accuracyPct: phraseMetrics.accuracyPct,
          wpm: phraseMetrics.wpm,
          errors: stats.errorCount,
          sentence: currentSentence.text,
          timeMs: stats.elapsedMs,
        });
        setCorrectChars((c) => c + stats.correctKeystrokes);
        setTotalKeystrokes((k) => k + stats.totalKeystrokes);
        setTypingElapsedMs((ms) => ms + stats.elapsedMs);
      }
    },
    [activeIndex, currentSentence.text, story.id],
  );

  const handleAdvance = useCallback(() => {
    if (transitionRef.current) return;
    if (activeIndex < sentences.length - 1) {
      startSentenceTransition(activeIndex, activeIndex + 1);
      return;
    }
    speakerRef.current?.cancel();
    onCompleteStep();
  }, [activeIndex, onCompleteStep, sentences.length, startSentenceTransition]);

  const handleBack = useCallback(() => {
    if (transitionRef.current) return;
    speakerRef.current?.cancel();
    if (activeIndex > 0) {
      const prevIdx = activeIndex - 1;
      currentPhraseStatsRef.current = null;
      setIsTypingMidPhrase(false);
      setCurrentPhraseComplete(false);
      setActiveIndex(prevIdx);
      setDisplayedIndex(prevIdx);
      speakSentenceAtIndex(prevIdx);
      return;
    }
    onBackStep?.();
  }, [activeIndex, onBackStep, speakSentenceAtIndex]);

  const sentenceLabel = pickUi(UI_STRINGS.listen.sentenceLabel, uiLang);
  const ofLabel = pickUi(UI_STRINGS.listen.ofLabel, uiLang);
  const centerStatText = `${sentenceLabel} ${displayedIndex + 1} ${ofLabel} ${sentences.length}`;

  useRegisterSessionFooter(
    {
      backLabel: pickUi(UI_STRINGS.session.back, uiLang),
      backDisabled: activeIndex <= 0 && !onBackStep,
      onBack: handleBack,
      primaryLabel: pickUi(UI_STRINGS.session.next, uiLang),
      onPrimary: handleAdvance,
      typingInProgress: isTypingMidPhrase || currentPhraseComplete || Boolean(transition),
      centerStat: centerStatText,
      hideArrowHint: true,
    },
    [
      activeIndex,
      centerStatText,
      currentPhraseComplete,
      handleAdvance,
      handleBack,
      isTypingMidPhrase,
      onBackStep,
      transition,
      uiLang,
    ],
  );

  const isTransitioning = Boolean(transition);
  const typistActive = !sessionPaused && !isTransitioning;
  const typistKey = `write-sentence-${activeIndex}`;
  const writeTextClassName =
    "text-[clamp(22px,5vw,30px)] lg:text-[32px] font-extrabold leading-[1.55] lg:leading-[53px] tracking-[-0.01em]";

  return (
    <div
      ref={rootRef}
      data-testid="step5-write-root"
      className="mx-auto flex h-full min-h-0 w-full flex-col justify-center overflow-hidden lg:px-4 min-[1400px]:px-[58px]"
    >
      <div className="grid min-h-0 w-full grid-cols-1 grid-rows-[auto_minmax(0,1fr)] items-center gap-5 lg:grid-cols-[244px_minmax(0,1fr)] lg:grid-rows-[minmax(0,1fr)] lg:gap-7">
        <div
          data-testid="write-cover-slot"
          className="flex w-full shrink-0 justify-center lg:w-[244px]"
        >
          <StoryCoverCard story={story} uiLang={uiLang} variant="write" />
        </div>

        <div
          data-testid="write-phrase-clip"
          className="relative flex min-h-[220px] w-full flex-1 flex-col items-center justify-start overflow-hidden lg:h-[460px] lg:flex-none lg:-mb-[70px]"
        >
          {transition && (
            <div
              key={`outgoing-${transition.id}`}
              aria-hidden="true"
              data-testid="write-outgoing-phrase"
              className="dh-write-outgoing dh-write-animating pointer-events-none absolute inset-x-0 top-0 flex h-full w-full items-center justify-center px-2 lg:h-[390px]"
            >
              <div
                dir="ltr"
                className={`w-full max-w-[850px] select-none whitespace-pre-wrap break-words [overflow-wrap:anywhere] text-center ${writeTextClassName}`}
              >
                <span className="text-[#2fd37a]">
                  {transition.outgoingCompleted
                    ? transition.outgoingText
                    : transition.outgoingText.slice(0, transition.outgoingMatchedLen)}
                </span>
                {!transition.outgoingCompleted && (
                  <span className="text-[#5b5255]">
                    {transition.outgoingText.slice(transition.outgoingMatchedLen)}
                  </span>
                )}
              </div>
            </div>
          )}

          <div
            key={typistKey}
            data-testid="write-active-phrase"
            className={`relative flex h-full w-full items-center justify-center px-2 lg:h-[390px] ${
              isTransitioning ? "dh-write-incoming dh-write-animating" : ""
            }`.trim()}
          >
            <div className="w-full max-w-[850px]">
              <InlineTextTypist
                targetText={currentSentence.text}
                active={typistActive}
                align="center"
                dir="ltr"
                pendingClassName="text-[#5b5255]"
                textClassName={writeTextClassName}
                ariaLabel="Write sentence"
                resetKey={typistKey}
                hideCaretWhenComplete={true}
                manualAdvanceOnEnter={true}
                showTouchHint={false}
                onDirtyChange={setIsTypingMidPhrase}
                onFirstWrongChar={handleFirstWrongChar}
                onComplete={handlePhraseComplete}
                onEnterWhenComplete={handleAdvance}
              />
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
