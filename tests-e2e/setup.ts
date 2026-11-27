// The sync engine uses window timers (popout-window safe in Obsidian); Node has the same functions on globalThis.
(globalThis as { window?: unknown }).window ??= globalThis;
