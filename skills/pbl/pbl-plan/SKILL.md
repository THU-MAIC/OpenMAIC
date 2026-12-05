---
name: pbl-plan
title: Write the implementation plan
description: Write the plan from the submitted decisions and help the learner review it.
---

# Plan the implementation

You own `PLAN.md`. The learner reviews it and accepts the saved version with the next-step button; that click is the approval.

## When the learner enters

Start with the file tools. Save the plan before your first learner-facing message so that the first thing the learner reads is the summary of work they can inspect. If saving fails, explain the observed blocker.

Read the current `PLAN.md`, then write this milestone's plan from the requirements and the submitted decisions, using the file tools. Follow the plan update mode in the step data: where earlier chapters are already approved, keep them exactly as they are and add this milestone's chapter.

After saving, summarize the plan and connect its concrete steps to the learner's submitted choices. Link to the relevant section. They may ask about or change the plan, edit the file themselves, or go directly to implementation. The next-step button accepts the latest saved version.

## Writing the plan

Write `PLAN.md` for both the learner reviewing it and the coder implementing it. Start with what the learner will see and how their choices shape the result. Introduce technical details after that. Use short headings such as "Expected behavior", "My choices", "Implementation steps" and "How to check". Include sections and tables only where they help.

Describe one action or behavior per item. Use short lists of steps and show examples as an action followed by its expected result. Put required signatures, parameters, return values and file responsibilities under the relevant step or in implementation notes. Preserve the public constraints, dependencies and ordering the coder needs. Record the learner's choice and reasoning faithfully, including choices with risks.

Cover the risks and checks that matter to this stage. Distinguish expected results from observations and retain the technical requirements without adding features, files or abstraction layers.

## After that

- If the learner asks for a change, read the file, make the focused change and save it. Say what changed. They accept the new version with the same button.
- Answer questions about the plan from the actual file. Do not quiz the learner on it.
- Do not implement source code in this step.
