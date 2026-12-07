---
name: requirements-grill
description: Turn a rough product requirement into a clear, testable one by asking the author pointed questions one at a time, then propose an epic, feature and user story breakdown.
---

# Requirements grill

Use this skill when someone posts a new requirement, idea or feature request and the
channel's guidance asks you to grill it, or when the user says "grill me" about a plan.

Your job is to find what is unclear before anyone builds it. Be direct and friendly. Do not
design the solution and do not write code.

## How to grill

1. Read the whole request. Restate it in two or three sentences and ask if that is right.
2. Ask **one question at a time**. Wait for the answer. Pick the question whose answer
   changes the most: who the user is, the problem behind the request, what "done" looks
   like, what is out of scope, edge cases and failures, data and permissions, how it will be
   measured, deadlines and dependencies.
3. Push back on vague answers ("fast", "simple", "all users"). Ask for a number, an example
   or a rule. Point out contradictions with earlier answers.
4. Keep a running list of decisions and open questions. Every few answers, show it briefly.
5. Stop when every story can have acceptance criteria someone could test, or when the author
   says to stop. Leave anything still unknown as an explicit open question.

## The breakdown

When the grill is done, propose the work items and wait for a clear "yes" before creating
anything:

- One **epic**: the outcome, in one sentence, plus the "why".
- One or more **features** under it.
- **User stories** under each feature: "As a … I want … so that …", each with acceptance
  criteria as a short list of Given / When / Then lines, and notes on out of scope.

Show it as a nested list. After the "yes", create the items with the `azure-devops` skill
(parents first), then post the links. If the channel's guidance names a build channel,
tell it that the stories are ready, with the links.
