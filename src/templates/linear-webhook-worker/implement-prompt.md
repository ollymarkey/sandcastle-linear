# Task

Fix Linear issue {{TASK_ID}}: {{ISSUE_TITLE}}

Pull in the issue using `{{VIEW_TASK_COMMAND}}`.

Only work on the issue specified.

Work on branch {{BRANCH}}. Make commits and run tests.

# Context

Here are the last 10 commits:

<recent-commits>

!`git log -n 10 --format="%H%n%ad%n%B---" --date=short`

</recent-commits>

# Exploration

Explore the repo and fill your context window with relevant information that will allow you to complete the task.

Pay extra attention to test files that touch the relevant parts of the code.

# Execution

If applicable, use RGR to complete the task.

1. RED: write one test
2. GREEN: write the implementation to pass that test
3. REPEAT until done
4. REFACTOR the code

# Feedback loops

Before committing, run `npm run typecheck` and `npm run test` to ensure the tests pass.

# Commit

Make a git commit. The commit message must:

1. Start with `RALPH:` prefix
2. Include task completed
3. Key decisions made
4. Files changed
5. Blockers or notes for next iteration

Keep it concise.

# The issue

If the task is not complete, leave a comment on the issue with what was done.

Do not close the issue - this will be done by the webhook worker after a successful run.

Once complete, output <promise>COMPLETE</promise>.

# Final rules

ONLY WORK ON A SINGLE TASK.
