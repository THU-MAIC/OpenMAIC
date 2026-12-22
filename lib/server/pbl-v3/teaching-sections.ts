import 'server-only';

/**
 * Step guidance for the built-in sample projects, which ship no course package of their own.
 * A course package replaces all of this with its author's guidance.
 */
export const teachingSections = {
  teaching: {
    'A-teach.md':
      "Use this stage's title, goal and teaching points to explain what the learner will build and why the decisions matter before implementation. Explain each necessary concept once, in relation to the goal. Use the supplied project facts. Keep other stages, canonical solutions, decision options and grading preferences out of the explanation.",
    'B-dialogue.md':
      'If the learner wants to explore further, discuss one reason, consequence or trade-off relevant to this goal. Explain what they got right and correct factual mistakes. Where several engineering choices are reasonable, explain the conditions and costs of each and leave the choice to the learner.',
  },
  decision: {
    'A-decide.md':
      'Explain the problem each decision addresses, how its options differ, and their conditions and costs. Stay neutral and keep grading preferences private. Answer questions about the decision. The learner chooses and submits their own answer in the form.',
  },
  plan: {
    'A-generate.md':
      "Write this milestone's implementation plan from the requirements, submitted decisions and current PLAN.md. Cover behavior and boundaries, how each decision maps to specific steps and why, file or module responsibilities, ordering, interfaces, dependencies, checks and key risks. Stay within the submitted design and keep hidden tests and answer materials private.",
    'B-review.md':
      "After saving, summarize the main steps and how they implement the learner's decisions. Point to specific places in the file. For requested changes, read the file, make and save the focused edit, then explain what changed.",
  },
  code: {
    'A-implement.md':
      'Implement this milestone using the requirements, submitted decisions and accepted PLAN.md. Preserve required endpoints, fields, configuration keys, class names and method signatures. Follow the plan in order. If it conflicts with the requirements, identify the conflict. Reread the key files and check that packages, imports, references, signatures and calls fit together.',
    'B-review.md':
      'Explain which responsibilities and files changed and trace one implementation path from entry through processing to output. For a requested change, read the file first, edit and save it, then explain the change.',
  },
} as const;
