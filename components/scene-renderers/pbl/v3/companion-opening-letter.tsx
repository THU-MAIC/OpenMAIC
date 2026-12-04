'use client';

import { ChevronRight, Compass } from 'lucide-react';
import {
  useCallback,
  useEffect,
  useEffectEvent,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { useI18n } from '@/lib/hooks/use-i18n';
import { OpeningLetterSpotlight } from './opening-letter-spotlight';
import './companion-opening-letter.css';

export type OpeningLetterPhase = 'sealed' | 'open' | 'returning';

function EnvelopeFace({ title, caption }: { title?: string; caption?: string }) {
  return (
    <span className="pbl-opening-envelope-face">
      <span className="pbl-opening-flap" />
      {title && (
        <span className="pbl-opening-envelope-copy">
          <strong>{title}</strong>
          <span>
            {caption}
            <ChevronRight size={12} aria-hidden="true" />
          </span>
        </span>
      )}
      <span className="pbl-opening-postage">
        <Compass size={16} strokeWidth={1.5} />
      </span>
    </span>
  );
}

const GUIDE_CURVE =
  'M6 46C27 45 31 13 64 13C89 13 103 32 95 47C88 61 63 63 59 48C55 31 81 23 102 32S135 65 158 80';

function LetterGuide() {
  const mask = useId();
  const ink = `${mask}-ink`;
  return (
    <svg
      className="pbl-letter-guide"
      viewBox="0 0 166 88"
      fill="none"
      aria-hidden="true"
      focusable="false"
    >
      <defs>
        <linearGradient id={ink} x1="0" y1="0" x2="0" y2="1">
          <stop offset="64%" stopColor="currentColor" />
          <stop offset="100%" stopColor="var(--letter-guide-tip)" />
        </linearGradient>
        <mask id={mask} maskUnits="userSpaceOnUse" x="0" y="0" width="166" height="88">
          <path
            className="pbl-letter-guide-draw"
            d={GUIDE_CURVE}
            pathLength="1"
            stroke="white"
            strokeWidth="5"
          />
        </mask>
      </defs>
      <g mask={`url(#${mask})`}>
        <path className="pbl-letter-guide-line" d={GUIDE_CURVE} stroke={`url(#${ink})`} />
        <path className="pbl-letter-guide-flash" d={GUIDE_CURVE} pathLength="1" />
      </g>
      <path className="pbl-letter-guide-head" d="m152 69 7 12-14-1" />
    </svg>
  );
}

function OpeningEnvelope({
  title,
  caption,
  label,
  animateArrival,
  onArrived,
  onReceive,
}: {
  title: string;
  caption: string;
  label: string;
  animateArrival: boolean;
  onArrived?: () => void;
  onReceive: (button: HTMLButtonElement) => void;
}) {
  // Keep this delivery stable while the host records it for the next visit to the avatar.
  const [fly] = useState(animateArrival);
  const button = useRef<HTMLButtonElement>(null);
  const landed = useRef(!fly);
  const reported = useRef(false),
    received = useRef(false);
  const latestArrival = useRef(onArrived);
  useLayoutEffect(() => {
    latestArrival.current = onArrived;
  }, [onArrived]);
  const report = useCallback(() => {
    const visible =
      document.visibilityState !== 'hidden' &&
      button.current &&
      button.current.checkVisibility?.({ visibilityProperty: true, opacityProperty: true }) !==
        false;
    if (!visible || reported.current) return;
    reported.current = true;
    latestArrival.current?.();
  }, []);
  function receive() {
    if (!button.current || received.current) return;
    received.current = true;
    report();
    onReceive(button.current);
  }
  useEffect(() => {
    const motion = window.matchMedia?.('(prefers-reduced-motion: reduce)');
    const arrival = button.current?.querySelector<HTMLElement>('.pbl-opening-arrival');
    const afterDelivery = (event: AnimationEvent) => {
      if (
        event.target === arrival &&
        event.animationName === 'pbl-opening-deliver' &&
        document.visibilityState !== 'hidden'
      ) {
        landed.current = true;
        report();
      }
    };
    const syncVisibility = () => {
      const hidden = document.visibilityState === 'hidden';
      button.current?.toggleAttribute('data-paused', hidden);
      if (hidden) return;
      if (!fly || motion?.matches || landed.current) {
        landed.current = true;
        report();
      }
    };
    syncVisibility();
    arrival?.addEventListener('animationend', afterDelivery);
    document.addEventListener('visibilitychange', syncVisibility);
    motion?.addEventListener?.('change', syncVisibility);
    return () => {
      arrival?.removeEventListener('animationend', afterDelivery);
      document.removeEventListener('visibilitychange', syncVisibility);
      motion?.removeEventListener?.('change', syncVisibility);
    };
  }, [fly, report]);
  return (
    <button
      ref={button}
      className="pbl-opening-envelope"
      data-testid="pbl-opening-envelope"
      data-fly={fly || undefined}
      type="button"
      aria-label={label}
      onClick={receive}
    >
      <span className="pbl-opening-arrival" aria-hidden="true">
        <EnvelopeFace title={title} caption={caption} />
      </span>
      <LetterGuide />
    </button>
  );
}

export function CompanionOpeningLetter({
  phase,
  animateArrival = true,
  onArrived,
  projectTitle,
  roleName,
  overview,
  onReceive,
  onReturned,
}: {
  phase: OpeningLetterPhase;
  animateArrival?: boolean;
  onArrived?: () => void;
  projectTitle: string;
  roleName?: string;
  overview: ReactNode;
  onReceive: () => void;
  /** Finishes the visual handoff. The host owns the start command and its outcome. */
  onReturned?: () => void;
}) {
  const { t } = useI18n();
  const sheet = useRef<HTMLDivElement>(null);
  const focusPaper = useRef(false);
  const receivedFrom = useRef<DOMRect | null>(null);
  const returned = useEffectEvent(() => onReturned?.());

  function receive(button: HTMLButtonElement) {
    focusPaper.current = button === document.activeElement;
    receivedFrom.current =
      button.querySelector('.pbl-opening-envelope-face')?.getBoundingClientRect() ?? null;
    onReceive();
  }

  useLayoutEffect(() => {
    if (phase === 'open' && focusPaper.current) {
      sheet.current?.focus({ preventScroll: true });
      focusPaper.current = false;
    }
  }, [phase]);

  useLayoutEffect(() => {
    const before = receivedFrom.current;
    const paper = sheet.current;
    const letter = paper?.parentElement;
    if (phase !== 'open' || !before || !paper || !letter) return;
    receivedFrom.current = null;
    const after = paper.getBoundingClientRect();
    if (before.width && before.height && after.width && after.height) {
      const scaleX = paper.offsetWidth / after.width,
        scaleY = paper.offsetHeight / after.height;
      letter.style.setProperty('--opening-x', `${(before.left - after.left) * scaleX}px`);
      letter.style.setProperty('--opening-y', `${(before.top - after.top) * scaleY}px`);
      letter.style.setProperty('--opening-width', `${before.width * scaleX}px`);
      letter.style.setProperty('--opening-height', `${before.height * scaleY}px`);
      letter.style.setProperty('--opening-scale-x', String(before.width / after.width));
      letter.style.setProperty('--opening-scale-y', String(before.height / after.height));
    }
    letter.setAttribute('data-unfolding', '');
    return () => {
      letter.removeAttribute('data-unfolding');
    };
  }, [phase]);

  useEffect(() => {
    if (phase !== 'returning') return;
    const letter = sheet.current?.parentElement;
    if (!letter) return;
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      returned();
    };
    const afterFlight = (event: AnimationEvent) => {
      if (event.target === letter && event.animationName === 'pbl-opening-return') finish();
    };
    const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    letter.addEventListener('animationend', afterFlight);
    // Backgrounded or animation-suppressed workspaces may never emit animationend.
    const timer = setTimeout(finish, reduced ? 0 : 900);
    return () => {
      clearTimeout(timer);
      letter.removeEventListener('animationend', afterFlight);
    };
  }, [phase]);

  const label = [t('pblV3.assistant.openLetter'), t('pblV3.overview.title'), projectTitle, roleName]
    .filter(Boolean)
    .join(' · ');
  return (
    <div
      className="pbl-opening-letter"
      data-testid="pbl-opening-letter"
      data-phase={phase}
      inert={phase === 'returning'}
    >
      <OpeningLetterSpotlight label={label} active={phase === 'sealed'}>
        {phase === 'sealed' && (
          <OpeningEnvelope
            title={t('pblV3.overview.title')}
            caption={t('pblV3.assistant.openLetter')}
            label={label}
            animateArrival={animateArrival}
            onArrived={onArrived}
            onReceive={receive}
          />
        )}
      </OpeningLetterSpotlight>
      {phase !== 'sealed' && (
        <>
          <div
            ref={sheet}
            role="region"
            tabIndex={-1}
            aria-label={projectTitle || t('pblV3.overview.title')}
            className="pbl-opening-paper"
            data-testid="pbl-opening-paper"
          >
            {overview}
          </div>
          {phase === 'open' && (
            <span aria-hidden="true" className="pbl-opening-caught">
              <EnvelopeFace />
            </span>
          )}
        </>
      )}
    </div>
  );
}
