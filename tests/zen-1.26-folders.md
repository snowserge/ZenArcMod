# Zen 1.26b collapsed folder visibility (2.6.2)

## Cause

With **Always show loaded tabs in collapsed folders** enabled, a collapsed
folder containing a loaded tab kept its sleeping rows physically visible.
The module still set its hidden markers and the folder's collapsed flag.
The failure was in the CSS cascade, not the click handler or loaded-state test.

Zen 1.26b adds `display: flex !important` inside
`#tabbrowser-tabs .tabbrowser-tab`. This has specificity `(1,1,0)`.
The mod's old `[data-zsc-loaded-folders] [data-zsc-folder-hidden]` rule has
specificity `(0,2,0)`, so its important `display: none` loses to Zen's ID.
When all tabs are sleeping, hiding the whole container can mask this conflict;
when a loaded row keeps the container visible, sleeping rows remain visible too.

Verified against the installed 1.26b application's packaged stylesheet and
[the 1.26b source](https://github.com/zen-browser/desktop/blob/a9b6d24f890de22ec0ea6b547d278431a2c02ed1/src/zen/tabs/zen-tabs/vertical-tabs.css#L338-L343).

## Minimal change

Scope the module's hiding, container, start and motion rules through
`#tabbrowser-tabs`. Hidden rows now have specificity `(1,2,0)`, above the native
rule. Apply the same scope to temporary motion rules so they can still display
leaving rows until their animation finishes. Keep the existing container
column layout and all folder event hooks, collapsed flags, preferences, loaded
state, selection and sizing behavior.

## Regression coverage

The existing real Firefox layout fixture now includes the native nested rule
from Zen 1.26b, rather than a simplified stylesheet with no competing important
display rule. A baseline restores the old module selector specificity and
asserts that sleeping rows have hidden markers but **nonzero measured height**
after animation completion. The fixed module is then checked with zero, one
and two loaded tabs plus six sleeping tabs, through repeated collapse, reversal
and expansion. Hidden sleeping rows must have **zero actual height**; testing
only the marker would miss this bug. The previous all-sleeping horizontal-layout
baseline remains covered.

Run `node --check zen-safe-close.uc.js`, `node --test`, and the existing
`tests/browser/folder-layout.cjs` Firefox job on macOS/Linux. The Node suite also
covers nested folders, cancellation, hot reload, scroll preservation, session
memory, gestures, native sync and uBlock sync.

This fixture uses a real layout engine with simulated Zen manager plumbing.
It does not constitute an interactive test of the user's complete Zen profile.
The local installed Zen 1.26b headless test exited during macOS initialization;
no personal profile or installed mod was changed during the investigation.

## Live acceptance

1. Update to 2.6.2, restart Zen, and keep the loaded-folder option enabled.
2. With a folder containing a selected loaded tab, another loaded tab and several
   sleeping tabs, collapse it: only the two loaded rows should remain visible.
3. Expand it: all rows should return. Repeat quickly during the animation and
   with nested folders, each density and a folder containing only sleeping tabs.
4. Load/unload a row while collapsed, then restart with session memory enabled.
   Check visibility follows its loaded state and the header stays reachable.
5. Disable the option: native selected-tab visibility should resume. Re-enable
   it and repeat without changing tab selection or loading sleeping pages.
