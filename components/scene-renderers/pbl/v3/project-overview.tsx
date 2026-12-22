'use client';

import split from 'lodash/split';
import { ChevronDown, Compass, Map, Monitor, Route } from 'lucide-react';
import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { useI18n } from '@/lib/hooks/use-i18n';
import type { ProjectHeroDetails } from '@/lib/pbl/project-hero';
import type { LearningView } from '@/lib/pbl/v3/types';
import { textUnits } from '@/lib/video-export/text-units';

export const PROJECT_OVERVIEW_ID = 'pbl-project-overview';

/**
 * Before the project starts, the card scrolls between its header and its start action.
 * In the transcript the same card uses its natural height, so the transcript owns scrolling.
 */
export function ProjectOverview({
  view,
  hero,
  startAction,
}: {
  view: LearningView;
  hero?: ProjectHeroDetails;
  startAction?: ReactNode;
}) {
  const { t } = useI18n();
  const titleId = useId();
  const milestones = view.milestones ?? [];
  const singleMilestone = milestones.length === 1;
  const outcome = hero?.finishedWork;
  const fourStage = view.state?.journey === 'four-stage';
  const first = milestones[0];
  const finishedWork = outcome || (singleMilestone ? first?.outcome : undefined);
  const lead = finishedWork || hero?.description || (singleMilestone ? first?.goal : undefined);
  const leadLabel = t(finishedWork ? 'pblV3.overview.finishedWork' : 'pblV3.overview.projectGoal');
  const projectTitle = hero?.title || view.title;
  const steps = first?.stages ?? [];
  const firstStep = steps[0] ?? 'learnAndDecide';
  // Which edges of the body have more to read, so only those fade.
  const [more, setMore] = useState({ above: false, below: false });
  const body = useRef<HTMLDivElement | null>(null);
  const measure = useCallback((node: HTMLDivElement | null) => {
    if (!node) return;
    const above = node.scrollTop > 2;
    const below = node.scrollHeight - node.scrollTop - node.clientHeight > 2;
    setMore((seen) => (seen.above === above && seen.below === below ? seen : { above, below }));
  }, []);
  // A guide opened, a card resized, a pane narrowed: the edges change without a scroll.
  useEffect(() => {
    const node = body.current;
    if (!node || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => measure(node));
    observer.observe(node);
    const content = node.querySelector('.pbl-overview-content');
    if (content) observer.observe(content);
    return () => observer.disconnect();
  }, [measure]);

  function guideToggled(guide: HTMLDetailsElement) {
    const node = body.current;
    measure(node);
    if (!guide.open || !node || node.scrollHeight <= node.clientHeight) return;

    const viewport = node.getBoundingClientRect();
    const section = guide.getBoundingClientRect();
    if (!viewport.height || (section.top >= viewport.top && section.bottom <= viewport.bottom))
      return;

    // The classroom can scale the card. Scroll in the body's own pixels, leaving its
    // sticky fade above the section title. A short guide stops at the end of the content.
    const topFade = node.firstElementChild?.clientHeight ?? 0;
    node.scrollBy({
      top: ((section.top - viewport.top) * node.clientHeight) / viewport.height - topFade,
      behavior: window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
        ? 'instant'
        : 'smooth',
    });
  }

  const header = (
    <header
      className={`relative flex min-w-0 shrink-0 items-center gap-2.5 pt-3 ${fourStage ? '' : 'px-3.5 pb-2'}`}
    >
      <span className="pbl-overview-icon grid size-9 shrink-0 place-items-center rounded-xl border">
        <Map size={18} aria-hidden="true" />
      </span>
      <div className="min-w-0 flex-1">
        <span id={titleId} className="pbl-overview-accent block text-sm font-medium">
          {t('pblV3.overview.title')}
        </span>
        {fourStage ? (
          <Passage
            key={projectTitle}
            label={t('pblV3.overview.title')}
            items={projectTitle}
            budget={72}
            as="h3"
            className="mt-0.5 text-lg font-semibold leading-snug"
          />
        ) : (
          <h3 className="mt-0.5 break-words text-lg font-semibold leading-snug">{projectTitle}</h3>
        )}
      </div>
    </header>
  );

  return (
    <section
      id={PROJECT_OVERVIEW_ID}
      aria-labelledby={titleId}
      className="pbl-project-overview relative flex min-h-0 min-w-0 flex-col overflow-hidden rounded-2xl border"
    >
      {!fourStage && header}
      <div
        ref={body}
        className={`pbl-overview-scroll min-h-0 flex-1${startAction ? ' overflow-y-auto' : ''}`}
        tabIndex={startAction ? 0 : undefined}
        aria-label={t('pblV3.overview.title')}
        onScroll={(event) => measure(event.currentTarget)}
      >
        {/* Edges fade only where text continues: a sticky veil, not a hard cut. */}
        <div
          aria-hidden="true"
          className="pbl-overview-fade pbl-overview-fade-top"
          data-show={more.above || undefined}
        />
        <div className="pbl-overview-content relative space-y-3 px-3.5 pb-3 text-sm leading-[1.55]">
          {fourStage && (
            <>
              {header}
              {lead && (
                <div className="pbl-overview-result rounded-xl border p-3">
                  <h4 className="pbl-overview-accent mb-1 text-sm font-semibold">{leadLabel}</h4>
                  <Passage
                    key={lead}
                    label={leadLabel}
                    items={lead}
                    budget={90}
                    className="font-medium"
                  />
                </div>
              )}
              <div>
                <h4 className="pbl-overview-label">{t('workspace.tour.start.title')}</h4>
                {first && first.title !== projectTitle && (
                  <Passage
                    key={first.id}
                    label={t('workspace.tour.start.title')}
                    items={first.title}
                    budget={52}
                    className="font-semibold"
                  />
                )}
                <p>
                  {t(
                    firstStep === 'learnAndDecide'
                      ? 'pblV3.overview.firstDecision'
                      : `pblV3.journey.steps.${firstStep}`,
                  )}
                </p>
              </div>
            </>
          )}
          {!fourStage && hero?.description && (
            <div>
              <h4 className="pbl-overview-label me-2 inline">{t('pblV3.overview.projectGoal')}</h4>
              <p className="inline">{hero.description}</p>
            </div>
          )}
          {!fourStage && outcome && (
            <div className="pbl-overview-result rounded-xl border p-2.5">
              <h4 className="pbl-overview-accent me-2 inline text-sm font-semibold">
                {t('pblV3.overview.finishedWork')}
              </h4>
              <p className="inline font-medium">{outcome}</p>
            </div>
          )}
          {!fourStage && milestones.length > 0 && (
            <div>
              <h4 className="pbl-overview-label">{t('pblV3.overview.roadmap')}</h4>
              <ol
                aria-label={t('pblV3.overview.roadmap')}
                data-single={singleMilestone}
                className="pbl-overview-roadmap mt-1.5 grid gap-2"
              >
                {milestones.map((milestone, index) => {
                  const combined = milestone.goal === milestone.outcome;
                  return (
                    <li
                      key={milestone.id}
                      className="pbl-overview-milestone min-w-0 rounded-xl border p-2.5"
                    >
                      <div className="mb-1 flex items-center gap-2">
                        {!singleMilestone && (
                          <span className="pbl-overview-icon grid size-5 shrink-0 place-items-center rounded-full text-xs font-semibold tabular-nums">
                            {index + 1}
                          </span>
                        )}
                        <h5 className="text-[15px] font-semibold">
                          {milestone.title}
                          {milestone.optional && (
                            <span className="ms-2 text-xs font-normal">{t('pblV3.optional')}</span>
                          )}
                        </h5>
                      </div>
                      <div className="space-y-1">
                        {milestone.goal &&
                          (!singleMilestone || milestone.goal !== hero?.description) && (
                            <p>
                              <span className="pbl-overview-label me-2">
                                {t(
                                  combined ? 'pblV3.overview.goalAndResult' : 'pblV3.overview.goal',
                                )}
                              </span>
                              {milestone.goal}
                            </p>
                          )}
                        {milestone.outcome &&
                          !combined &&
                          (!singleMilestone || milestone.outcome !== outcome) && (
                            <p>
                              <span className="pbl-overview-label me-2">
                                {t('pblV3.overview.result')}
                              </span>
                              {milestone.outcome}
                            </p>
                          )}
                        {singleMilestone && !!milestone.concepts?.length && (
                          <div className="pt-1">
                            <p className="pbl-overview-label mb-1.5">
                              {t('pblV3.overview.concepts')}
                            </p>
                            <ul className="flex flex-wrap gap-1.5">
                              {milestone.concepts.map((concept) => (
                                <li key={concept} className="rounded-lg border px-2 py-1 text-xs">
                                  {concept}
                                </li>
                              ))}
                            </ul>
                          </div>
                        )}
                        {singleMilestone && !!milestone.deliverables?.length && (
                          <div className="pt-2">
                            <p className="pbl-overview-label mb-1">
                              {t('pblV3.overview.deliverables')}
                            </p>
                            <ul className="list-disc space-y-1 ps-4">
                              {milestone.deliverables.map((deliverable) => (
                                <li key={deliverable}>{deliverable}</li>
                              ))}
                            </ul>
                          </div>
                        )}
                      </div>
                    </li>
                  );
                })}
              </ol>
            </div>
          )}

          <OverviewDisclosure
            title={t(singleMilestone ? 'pblV3.overview.singleFlow' : 'pblV3.overview.eachStage')}
            onToggle={guideToggled}
          >
            <WorkflowSteps steps={steps} />
            <ul className="space-y-2 text-sm">
              {(
                [
                  [Compass, 'yourRole'],
                  [Monitor, 'preview'],
                  [Route, 'advance'],
                ] as const
              ).map(([Icon, key]) => (
                <li key={key} className="flex items-start gap-2">
                  <Icon
                    size={14}
                    className="pbl-overview-accent mt-0.5 shrink-0"
                    aria-hidden="true"
                  />
                  <span>{t(`pblV3.overview.${key}`)}</span>
                </li>
              ))}
            </ul>
          </OverviewDisclosure>
          {fourStage && milestones.length > 0 && (
            <OverviewDisclosure title={t('pblV3.overview.roadmap')} onToggle={guideToggled}>
              <MilestoneOutline milestones={milestones} projectTitle={projectTitle} lead={lead} />
            </OverviewDisclosure>
          )}
        </div>
        <div
          aria-hidden="true"
          className="pbl-overview-fade pbl-overview-fade-bottom"
          data-show={more.below || undefined}
        />
      </div>
      {startAction && (
        // The card's own last segment: the action sits on the card's ground, level with its
        // edges, and never floats over the text above it.
        <div className="pbl-overview-footer relative shrink-0 px-3.5 pb-3.5 pt-1">
          {startAction}
        </div>
      )}
    </section>
  );
}

function OverviewDisclosure({
  title,
  onToggle,
  children,
}: {
  title: string;
  onToggle: (details: HTMLDetailsElement) => void;
  children: ReactNode;
}) {
  const { t } = useI18n();
  return (
    <details
      className="pbl-overview-guide group"
      onToggle={(event) => {
        if (event.target === event.currentTarget) onToggle(event.currentTarget);
      }}
    >
      <summary className="pbl-overview-accent flex min-h-11 cursor-pointer list-none items-center justify-between gap-3 rounded-xl border px-3 py-2 text-sm font-semibold [&::-webkit-details-marker]:hidden">
        <span>{title}</span>
        <span className="pbl-overview-disclosure flex shrink-0 items-center gap-1.5 rounded-lg px-2.5 py-1 text-xs font-semibold">
          <span className="group-open:hidden">{t('pblV3.overview.expand')}</span>
          <span className="hidden group-open:inline">{t('pblV3.overview.collapse')}</span>
          <ChevronDown
            size={16}
            className="transition-transform group-open:rotate-180 motion-reduce:transition-none"
            aria-hidden="true"
          />
        </span>
      </summary>
      <div className="space-y-3 pt-2">{children}</div>
    </details>
  );
}

function WorkflowSteps({ steps }: { steps: string[] }) {
  const { t } = useI18n();
  if (!steps.length) return null;
  return (
    <ol className="mt-2 flex flex-wrap gap-x-2 gap-y-1.5 text-sm">
      {steps.map((step, index) => (
        <li key={`${index}:${step}`} className="flex items-center gap-1.5">
          <span className="pbl-overview-accent tabular-nums">{index + 1}</span>
          {t(`pblV3.journey.steps.${step}`)}
          {index < steps.length - 1 && (
            <span className="pbl-overview-label ms-0.5" aria-hidden="true">
              ›
            </span>
          )}
        </li>
      ))}
    </ol>
  );
}

type Milestones = NonNullable<LearningView['milestones']>;

function MilestoneOutline({
  milestones,
  projectTitle,
  lead,
}: {
  milestones: Milestones;
  projectTitle: string;
  lead?: string;
}) {
  const { t } = useI18n();
  const group = useId();
  const single = milestones.length === 1;
  const count = t('pblV3.overview.milestoneCount', { count: milestones.length });
  return (
    <div>
      <h4 className="pbl-overview-label">{count}</h4>
      <ol aria-label={count} className="mt-1.5 divide-y rounded-xl border px-3">
        {milestones.map((milestone, index) => {
          // A single-milestone course sometimes copies its finished work into a deliverable.
          const include = (text: string) =>
            !single ||
            ![projectTitle, lead, milestone.title].some((shown) => shown?.trim() === text.trim());
          const concepts = milestone.concepts?.filter(include) ?? [];
          const deliverables = milestone.deliverables?.filter(include) ?? [];
          const title = (
            <>
              {!single && (
                <span aria-hidden="true" className="pbl-overview-accent text-sm tabular-nums">
                  {index + 1}.
                </span>
              )}
              <span className="min-w-0 flex-1 font-semibold [overflow-wrap:anywhere]">
                {milestone.title}
              </span>
              {milestone.optional && (
                <span className="pbl-overview-label">{t('pblV3.optional')}</span>
              )}
            </>
          );
          const fields = (
            <div className="space-y-2 pb-3">
              {concepts.length > 0 && (
                <div>
                  <h6 className="pbl-overview-label">{t('pblV3.overview.concepts')}</h6>
                  <ul className="mt-1 flex flex-wrap gap-1.5">
                    {concepts.map((concept, i) => (
                      <li
                        key={i}
                        className="pbl-overview-icon max-w-full rounded-md border px-1.5 py-0.5 text-xs [overflow-wrap:anywhere]"
                      >
                        {concept}
                      </li>
                    ))}
                  </ul>
                </div>
              )}
              {deliverables.length > 0 && (
                <div>
                  <h6 className="pbl-overview-label">{t('pblV3.overview.deliverables')}</h6>
                  <Passage
                    label={t('pblV3.overview.deliverables')}
                    items={deliverables}
                    budget={110}
                    list
                  />
                </div>
              )}
            </div>
          );
          const hasDetails = concepts.length > 0 || deliverables.length > 0;
          return (
            <li key={milestone.id}>
              {!single && hasDetails ? (
                <details name={group} className="group/milestone">
                  <summary className="flex min-h-11 cursor-pointer list-none items-center gap-2 rounded-md py-2 focus-visible:outline-2 [&::-webkit-details-marker]:hidden">
                    {title}
                    <ChevronDown
                      size={16}
                      aria-hidden="true"
                      className="pbl-overview-accent shrink-0 transition-transform group-open/milestone:rotate-180 motion-reduce:transition-none"
                    />
                  </summary>
                  {fields}
                </details>
              ) : (
                <>
                  <h5 className="flex items-center gap-2 py-2">{title}</h5>
                  {hasDetails && fields}
                </>
              )}
            </li>
          );
        })}
      </ol>
    </div>
  );
}

// Do not divide an ordinary sentence or authored paragraph just to fill the page.
function segmentAt(
  granularity: Intl.SegmenterOptions['granularity'],
  fallback: (value: string) => string[],
) {
  const segmenter =
    typeof Intl.Segmenter === 'function' ? new Intl.Segmenter('und', { granularity }) : undefined;
  return (value: string) => segmenter?.segment(value) ?? fallback(value);
}
const boundaries = [
  (value: string) => value.split(/(?<=\n)/u),
  segmentAt('sentence', (value) => value.split(/(?<=[。！？])|(?<=[.!?])(?=\s)/u)),
  (value: string) => value.split(/(?<=[,，;；、:：])/u),
  segmentAt('word', (value) => value.split(/(?<=\s)|(?=\s)/u)),
  segmentAt('grapheme', (value) => split(value, '')),
];

// An authored line break also consumes vertical space in a narrow card.
function passageUnits(text: string) {
  return textUnits(text) + (text.match(/\n/g)?.length ?? 0) * 16;
}

function* pieces(text: string, budget: number, depth = 0): Generator<string> {
  const split = boundaries[depth];
  if (passageUnits(text) <= budget || !split) {
    yield text;
    return;
  }
  for (const part of split(text)) {
    yield* pieces(typeof part === 'string' ? part : part.segment, budget, depth + 1);
  }
}

/** Split only the exceptional long field; the open reader presents all its parts in order. */
function readableParagraphs(text: string, budget: number) {
  const paragraphs: string[] = [];
  let current = '';
  let used = 0;
  for (const part of pieces(text, budget)) {
    const size = passageUnits(part);
    if (current && used + size > budget) {
      paragraphs.push(current);
      current = '';
      used = 0;
    }
    current += part;
    used += size;
  }
  paragraphs.push(current);
  return paragraphs;
}

function Passage({
  label,
  items,
  budget,
  as: Tag = 'p',
  className = '',
  list,
}: {
  label: string;
  items: string | readonly string[];
  budget: number;
  as?: 'p' | 'h3' | 'h5';
  className?: string;
  list?: boolean;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const rows = useMemo(
    () =>
      (typeof items === 'string' ? [items] : items).map((item) => readableParagraphs(item, budget)),
    [items, budget],
  );
  const preview: string[][] = [];
  let used = 0;
  for (const row of rows) {
    const size = passageUnits(row[0]);
    if (preview.length > 0 && (preview.length >= 4 || used + size > budget)) break;
    preview.push([row[0]]);
    used += size;
    if (row.length > 1) break;
  }
  const hasMore = preview.length !== rows.length || rows.some((row) => row.length > 1);
  const content = (value: string[][]) => {
    const paragraphs = (row: string[]) =>
      row.map((part, i) => (
        <span key={i} className="block whitespace-pre-line [overflow-wrap:anywhere]">
          {part}
        </span>
      ));
    return list ? (
      <ul className="list-disc ps-4">
        {value.map((row, i) => (
          <li key={i}>{paragraphs(row)}</li>
        ))}
      </ul>
    ) : (
      <Tag className={className}>{paragraphs(value[0])}</Tag>
    );
  };
  if (!hasMore) return content(rows);
  // A native disclosure supplies keyboard and touch behavior. Keep the control before
  // the full text when open so collapsing a long passage never requires scrolling to its end.
  return (
    <div className="min-w-0">
      {!open && content(preview)}
      <details onToggle={(event) => setOpen(event.currentTarget.open)}>
        <summary className="pbl-overview-accent w-fit cursor-pointer rounded py-1 pe-2 text-xs font-semibold focus-visible:outline-2">
          {t(open ? 'pblV3.overview.collapse' : 'pblV3.overview.readFull')}
          <span className="sr-only"> · {label}</span>
        </summary>
        {open && content(rows)}
      </details>
    </div>
  );
}
