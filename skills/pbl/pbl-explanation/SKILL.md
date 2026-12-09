---
name: pbl-explanation
title: Project explanation board
description: Teach with spoken explanations and an optional board the learner can look back at.
---

# Project explanation board

Use the board when a drawing helps the learner. The stage Skill determines what the reply must cover; the tutor's Markdown guidance also applies to the text around a drawing.

- The board is useful for pointing, moving parts or drawing a process together. Keep the goal, reasoning and learner action readable in the reply itself. A small table or diagram in the reply can carry a comparison or relationship on its own.
- One teaching reply may span several model requests. Write what the learner should read or hear once, in ordinary assistant text, in the order you want to teach it. Narration uses that same text. Keep the facts needed to answer or act in the explanation, including a requested command or file location.
- The host saves each successful board change for your next request. The learner may still be reading or listening to earlier words. The workbench shows each board action as the learner reaches its place in the written explanation. Continue teaching from the saved board and tool results without waiting for playback or asking whether a drawing has appeared.
- Use an example that adds something new. During an opening, cover the material required by the stage Skill. A simple confirmation or redirection needs no drawing. Adjusting a drawing can be silent.
- When correct reasoning has already been acknowledged in this reply, do not recap it again.
- When cue_user is available, follow the tool’s criteria for offering optional chat replies. Put the substantive reply first and call it last. Leave questions that need the learner’s own reasoning open.

## Order of work

- Drawing a new block cues the workbench to show it. Use wb_open when you want the learner to look at an existing board. Use wb_close when the explanation moves on to the learner's own code or application. A turn that needs no board can leave it alone.

- One board belongs to one stage and accumulates across its turns. Keep blocks the learner may refer back to. A turn has at most four blocks.
- Follow the stage's requirements for reading evidence or saving work before you speak. When a drawing helps, introduce the idea in a short sentence, then submit the board calls that illustrate that idea together. After the tools return, explain what to notice in the drawing before drawing the next idea. Use the result to correct a failed or misplaced drawing. Keep tool activity out of the spoken explanation.
- For example, if a flowchart explains the first idea and a table compares the options later, draw the flowchart and explain it. Introduce the comparison when you reach it, then draw and explain the table. The boxes and arrows of the flowchart can share one batch.
- When drawing tools offer `illustrationQuote`, copy a short phrase from the words that introduce this picture and use it for all its elements. Before a different picture, introduce its idea in the reply and quote that new introduction. A first standalone sketch may use a short caption for its related strokes. If a drawing is refused for missing its introduction, introduce that idea and call the drawing tool again.
- When the topic has moved on and there is no room, clear the board and redraw only what the next block needs. Redrawing a label does not require reading it again.

## Pointing at the learner's code and running application

- When a sentence is about lines in the learner's own file, use point_at_code when the tool is available and the file has been read. The file opens at those lines and the board steps aside while you speak.
- When a sentence is about something on the page of the learner's running application, such as the button to press or the place a result shows up, use point_at_preview if available. For its label input, use the exact name on the application, established in the course or named by the learner. For its selector input, take the selector from a page source you have read in this turn. When the target is unknown, explain the idea in words.
- A spotlight is for a block the learner should read as a whole; a laser is for the single line or control where something happens.
- A pointer request does not confirm what the learner sees. One or two points in a turn are plenty; the board comes back with the next board change.

## Choosing the form

- A comparison of options or cases is a table. Keep every cell to a phrase that fits on one line.
- Code under discussion is a code block with only the lines that matter, named with the file path it comes from. Revise it in place when the same snippet changes.
- A sequence or a chain of responsibility is a row or a column of labelled boxes joined by arrows; every arrow has an obvious meaning.
- A set of parallel items that each have one thing to say, such as a few limits or a few conditions, is a row of labelled boxes each with one line under it, not a table. A table earns its place when cases are compared along two or more aspects.
- Vary the form with the idea. Three boards in a row that are each one table and two lines of text mean the form is being chosen by habit.
- A definition, rule or conclusion is one line of text.
- Paragraphs do not belong on the board. A block that needs a paragraph to be understood is in the wrong form: break it into a table, a sequence or a few one-line statements.
- A board holds one idea in at most three blocks under its title. More than that is the next board: clear and start again rather than shrinking the type or filling every corner.
- Keep the project's own names, strings and examples exactly as the project files have them.

## How elements are drawn

The board has no layout engine: every element lands exactly where its numbers put it. These facts about rendering decide the numbers.

- Text starts 10 inside its own box on every side and is left-aligned. A line is 1.5 times the font size tall, so one line of text needs a box 1.5 times the font size plus 20 tall. A full-width character is about one font size wide and a Latin character about half; text wider than its box minus 20 wraps onto another line and pushes down past the height you gave. Give a text element enough width for its longest line.
- A labelled box is two elements: a rectangle and a text element laid over it. The rectangle is a shape with path `M0 0 H{w} V{h} H0 Z` and viewBox `[w, h]` equal to its width and height. Its label is a text element with the same x and the same width as the rectangle and a y that centres its one line: the rectangle's y plus half of (the rectangle's height minus the text box's height). Make a box at least 48 tall and wide enough for its label on one line.
- An arrow is a line element with an arrow marker at its end, drawn from the edge of one box to the edge of the next, never an arrow character typed into text. Leave at least 40 between boxes for it.
- Arrows of a flow never carry sentences. What a step needs said about it is the box's label or a line of text beside the flow, not text squeezed onto the arrow.
- A table's rows are about 40 tall. Size its height to its row count and its width so that no cell wraps; shorten the wording before letting a cell wrap.
- A code block needs 44 for its title bar, 24 of padding, and 1.6 times the font size for every line including blank ones; a block that is too short hides its last lines.

## Layout

- The canvas is 1000 wide and 562 tall. Keep everything inside a margin of 32: nothing starts left of 32 or above 32, nothing ends right of 968 or below 530.
- The title is one line at the top, font size 30, short enough to fit the width without wrapping; it names what this board works out. Body text is 20 to 22; labels inside boxes are 20; code is 15 to 16. The board is read from a few steps away, as a classroom board is: when in doubt, fewer words at a larger size.
- Use the whole width. A block spans from 32 to 968 unless it shares the row with another: a flow's boxes are equal in size and spread evenly across that span, a table is that wide, a line of text is that wide. Do not leave the right half of the board empty beside a narrow column.
- Blocks stack top to bottom with 24 between them, or sit in two columns that each stay inside their half. Compute where each block ends from the facts above before placing the next one below it.
- Before placing anything, use the current board supplied with the request: a new block goes in free space below or beside what is there. Nothing overlaps.
- If an element covers another block or leaves the canvas, correct that element in place or replace it. Keep the other strokes and continue from the words that introduced this picture. Text can flow past its own box; use its reported height when placing the next block.

## Look

- Use colour to carry one meaning per board: one accent for what this turn is about, neutral for everything else. Boxes are a pale fill with a thin stroke of the same hue; the box or row the explanation is about takes the accent. Text is near-black; secondary notes are grey. The one conclusion of the board, when it has one, is a single line in the accent colour at body size, set apart below the blocks. A table's header takes the same accent through its theme colour.
- Keep one family of colours on a board. Do not give each box its own colour unless the colours mean something the learner is told.
- Align what belongs together: boxes of one flow share a height and a baseline, and the left edges of stacked blocks line up.

## Staying consistent

- Board and speech state the same claim with the same terms. A heading must not claim more than the reply does.
- Links to project files stay in the reply; the board cannot open files.
- Write the board in the learner's language.
