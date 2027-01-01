/** How the skills are grouped on the page, and the icon and colour each one has. */
import {
  BadgeCheck,
  BookOpenCheck,
  Brain,
  Feather,
  FlaskConical,
  HardHat,
  HeartHandshake,
  Hourglass,
  Lightbulb,
  Map as MapIcon,
  MousePointerClick,
  Newspaper,
  Orbit,
  Palette,
  Presentation,
  Puzzle,
  Scissors,
  Shapes,
  Target,
  Telescope,
  TrendingUp,
  WandSparkles,
  type LucideIcon,
} from 'lucide-react';

export type SkillCategory = 'teaching' | 'course' | 'style' | 'research' | 'making';

/** The order of the product's own skills on the page. */
export const CATEGORIES: SkillCategory[] = ['teaching', 'course', 'style', 'research', 'making'];

/**
 * What each skill that ships with the product is for, and its icon. Only this
 * page groups them; one the table does not know is for making courses.
 */
const SKILLS: Record<string, [SkillCategory, LucideIcon]> = {
  'feynman-learning': ['teaching', Lightbulb],
  'understanding-by-design': ['teaching', Target],
  'spiral-curriculum': ['teaching', Orbit],
  'learning-to-learn': ['teaching', Brain],
  'social-emotional-learning': ['teaching', HeartHandshake],
  'k12-core-literacy-planning': ['teaching', BookOpenCheck],
  'zone-of-proximal-development': ['teaching', TrendingUp],
  'predict-observe-explain': ['teaching', FlaskConical],
  'curriculum-planner': ['course', MapIcon],
  'deep-interactive': ['course', MousePointerClick],
  'workshop-style': ['course', Shapes],
  vocational: ['course', HardHat],
  'long-form-sitting': ['course', Hourglass],
  'journal-style': ['style', Newspaper],
  'teacher-style-clone': ['style', Feather],
  'style-clone': ['style', Palette],
  'lecture-style': ['style', Presentation],
  'papercraft-genui': ['style', Scissors],
  'deep-research': ['research', Telescope],
  'fact-check': ['research', BadgeCheck],
};

const HUES: Record<SkillCategory, string> = {
  teaching: 'violet',
  course: 'blue',
  style: 'rose',
  research: 'teal',
  making: 'amber',
};

export const skillCategory = (name: string): SkillCategory =>
  Object.hasOwn(SKILLS, name) ? SKILLS[name][0] : 'making';

export function skillMark(skill: { name: string; source: string }): {
  icon: LucideIcon;
  hue: string;
} {
  if (skill.source === 'user') return { icon: Puzzle, hue: 'green' };
  return {
    icon: Object.hasOwn(SKILLS, skill.name) ? SKILLS[skill.name][1] : WandSparkles,
    hue: HUES[skillCategory(skill.name)],
  };
}
