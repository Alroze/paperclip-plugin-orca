// Rendered OpenCode terminal screens, shaped like those of the nvidia-free workers that hit OmniRoute's HTTP 503 (brief text replaced).
export const PROMPT = [
  ' • New session                   +',
  '  ┃  Code-only review of the change on the exact head. Return PASS/BLOCK and all findings with file:line.',
  '  ┃',
];
export const FOOTER = [
  '     Build · NVIDIA Free · 1m 25s',
  '  ┃',
  '  ┃',
  '  ┃  Build · NVIDIA Free OmniRoute',
  '  ╹▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀',
  '  ~/orca/workspaces/repo/review-wt:Dev/review-wt         shift+tab agents  ctrl+p commands',
];
export const CAPACITY = [
  '     Error: nvidia/nvidia/model-a: skipped — nvidia/nvidia/model-a is at concurrency capacity (HTTP 503);',
  '     nvidia/nvidia/model-b: skipped — nvidia/nvidia/model-b is at concurrency capacity (HTTP 503); combo:nvidia-free-',
  '     slow: skipped — combo:nvidia-free-slow is at concurrency capacity (HTTP 503)',
];
export const capacityScreen = [...PROMPT, ...CAPACITY, ...FOOTER];
// The worker did some work first (its last message is a progress line), then hit the 503.
export const midRunScreen = [...PROMPT, '     Let me check whether the working tree matches the target commit.', '', '     + 1 command', ...CAPACITY,
  '     Build · NVIDIA Free · 3m 54s', '  ╹▀▀▀▀▀▀▀▀▀▀', '  …/review-wt:Dev/review-wt  38.2K (19%) · 83% cache  ctrl+p commands'];
export const okScreen = [...PROMPT, '     PASS 065a58dd', '', '     ## Findings', '     None blocking. Error handling in foo.ts:12 is correct.', ...FOOTER];

