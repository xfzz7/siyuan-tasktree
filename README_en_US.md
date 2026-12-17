# TaskTree for SiYuan

[中文](README.md) · [Release notes](https://github.com/xfzz7/siyuan-tasktree/releases/latest)

**Which task protects the next deadline?** TaskTree uses document hierarchy and hard dependencies to suggest importance and urgency. The four quadrants show the result. You can switch back to your original ratings and dates at any time.

Suppose “Submit for review” is rated high and due in 36 hours. Its unrated child “Prepare screenshots” inherits 85 points and that deadline. If “Get access” is a hard prerequisite of the child, it inherits the same floor and deadline. The unrated child adds no extra weight. A soft dependency only gives a reminder.

## Get started

1. Install TaskTree from the SiYuan marketplace on SiYuan 3.8.11 or later. Desktop, mobile and their browser frontends are supported.
2. Open the workbench, create a tree and use the document menu to add a document. Descendants join automatically. Double-click a node to open the note.
3. Connect a prerequisite to its successor. New links are soft. A hard link blocks starting or completing the successor until the prerequisite is complete or archived. Parent documents summarize distinct leaf tasks. Siblings have no implied order.
4. Switch to the decision matrix. The default filter shows unfinished tasks that can proceed across all trees. Select a point to inspect its sources. Switch back to tree mode to edit links. You can assign Auto Arrange in SiYuan’s shortcut settings.

## Read the matrix

Higher means more important. Further right means less time left. The boundaries are 50 points and 72 hours. Missing ratings and deadlines have separate areas. Choose one tree or all tasks. Filtering happens after scoring.

First, children take the highest rating and earliest deadline from themselves and active ancestors. Then unfinished hard prerequisites inherit these values from successors. Completed and archived tasks stop propagation. Each distinct manually rated hard successor contributes once to a bounded bonus. Estimated minutes do not affect urgency in 1.2.0. Suggestions never overwrite native ratings or dates. See the [algorithm and examples in Chinese](docs/v1.2-decision-matrix.md).

## Data and upgrades

Back up your SiYuan workspace before upgrading. Native databases hold membership, dependencies, status and attributes. A document shares its status across trees. Archiving hides it globally and counts as completion. Removing its last membership removes the task row but keeps the document. Canvas positions, zoom and folds are temporary.

Migration verifies native data before clearing obsolete files. If documents or database fields cannot be verified, check indexing, open notebooks and refresh before editing again. Avoid concurrent edits across devices. Native database edits can bypass workbench dependency checks.

Build with Node.js 22.13+, npm and zip. Run `npm ci`, `npm run check`, `npm test` and `npm run build` to create `package.zip`. [MIT license](LICENSE). The package includes third-party notices and the EPL-2.0 license for [elkjs 0.12.1](https://github.com/kieler/elkjs/tree/0.12.1).
