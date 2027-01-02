# Twring Design System

## 1. Goal

Create a premium, calm, modern call interface that can be implemented quickly and consistently.

This system defines behavior and semantic tokens more than final brand art. Brand colors/logo may evolve without changing product architecture.

## 2. Design personality

Twring should feel:

- precise;
- quiet;
- premium;
- technical without looking developer-only;
- alive during a call;
- trustworthy around actions.

Avoid:

- sci-fi HUD clutter;
- neon overload;
- chatbot bubbles as main call surface;
- fake equalizers;
- excessive blur/glass that reduces readability;
- a glow, a gradient fill and a hairline stacked on the same element. Pick one way to lift an element off black. (Audit 2026-11-12: `/connector/` and `/oauth/consent/` carried a glowing logo, haloed gradient buttons and glowing bullets while the home page beside them was flat; they now share the site's stylesheet.)

In the app, Twring's cyan looks lit (owner decision 2026-12-25, ADR-061): the main button, the round call and send buttons, a switch that is on, the active tab and the hero card carry a glow made of a tight bright rim and a wide faint one (`glow.button`, `glow.soft`, `glow.card`). The stronger glows stay for live things: the call orb, a speaking waveform, the online dot and a ringing Answer button. Nothing grey or red glows except a ringing Decline. The website stays flat (owner decision 2026-11-12, audit P1). The logo beside the wordmark is the glass picture itself and has no glow around it (2026-12-26).

The website and the app are one product. A screen in either should be recognisable as the other's: black stage, white type, cyan for the user and for the one action on the screen.

Since 2026-12-25 (ADR-061) the app keeps its pure black stage (#000000), with solid slate surfaces (#141B22), one fine edge around each card (#2B3842) and a teal gradient for the hero card. It must look cut, not moulded: tight corners, fine edges, flat fills and white words, never shine or soft blobs. An agent without a photo has a flat deep colour with a bright letter. Twring's own cyan stays exactly #19D6F2.

## 3. Tokens

Use a 4-point spacing base.

```text
xs  = 4
sm  = 8
md  = 12
lg  = 16
xl  = 24
2xl = 32
3xl = 48
```

Radii (the values in `apps/mobile/src/theme/tokens.ts`; this section used to suggest 10/16/24, which the app never used):

```text
xs = 10
sm = 12
md = 14   rows, fields
lg = 18
button = 16 wide buttons
xl = 22
card = 18 settings cards, the hero card, chat bubbles (ADR-061)
xxl = 28  sheets, the message box
pill = 999
```

Typography roles (family, size):

Since ADR-061 (2026-12-25) every role is Inter; the Manrope ExtraLight display face left the screens:

- display and screenTitle (Inter Bold 37, tight tracking): the title under the lockup row on every tab, and one-off hero lines;
- title (Inter SemiBold 24);
- headline (Inter SemiBold 19): the hero card name;
- rowTitle (Inter SemiBold 17): the name on a list row;
- rowLabel (Inter SemiBold 16): a settings row and button words;
- body (Inter 16/22), body-emphasis (Inter SemiBold 16/22);
- support (Inter 14): the line under a name and the value at the end of a row;
- sectionLabel (Inter SemiBold 14, sentence case, no tracking): group headings;
- tabLabel (Inter SemiBold 12);
- caption (Inter 13);
- diagnostic/mono (JetBrains Mono 13).

Do not hardcode type sizes, radii or colors in feature components. The 2026-11-12 audit counted 14 distinct font sizes, 24 distinct radius values and about 50 raw color literals in screens and components. New and touched code uses the tokens; when a value is missing, add a token here first.

## 4. Semantic colors

Define tokens:

- background;
- surface;
- surfaceRaised;
- textPrimary;
- textSecondary;
- border;
- accent;
- success;
- warning;
- danger;
- listening;
- speaking;
- reconnecting.

Brand palette remaps semantic tokens.

Text colors and their contrast (WCAG AA needs 4.5:1 for text), from `tokens.ts` since ADR-061:

```text
textPrimary    #FFFFFF   on background #000000 and surface #141B22, well above 7:1
textSecondary  #C3CEDB   section labels, row values, supporting copy
textTertiary   #A3AFBD   the quietest text people must read (4.5:1 or better on surface)
textMuted      #657382   disabled controls and decoration only
danger         #FF5C6C   words only: missed, failed, delete
dangerFill     #FF4D5E   the fill behind white on hang up, decline and missed badges
```

A switch is grey (#A3ABBB) with a white knob when off, cyan with a dark knob when on.

## 5. Theme scope

One polished launch theme is acceptable.

Do not delay launch for a theme editor.

System dark/light support is desirable only if design/QA capacity supports it well.

## 6. Motion

Motion communicates state.

Suggested bands:

- tap feedback: 80–140ms;
- small state change: 160–240ms;
- screen transition: platform-default / 220–320ms;
- ambient call presence: continuous but subtle.

Respect reduce-motion.

## 7. Call visualizer

Visualizer must be driven by real audio amplitude or semantic state.

Never animate “speech” while agent is silently working.

Implementation goals:

- few bars/points;
- bounded update frequency;
- native/UI-thread animation where practical;
- no excessive global state updates.

Audio stability beats visual fidelity.

## 8. Buttons

Primary: filled, high contrast, clear label.

Call End: distinct, large circular hit area.

Secondary: surface treatment; icons plus labels if icon meaning is ambiguous.

## 9. Cards

Agent card shows identity, readiness, and call action.

Do not add model badges, tool badges, token counts, or protocol metadata to normal cards.

## 10. Sheets

Use sheets for:

- transcript;
- approval;
- the agent's work list;
- advanced diagnostics.

Critical approvals must remain prominent.

The call's audio route is not a sheet: it is a small menu just above the Audio button
(`components/call/RouteMenu.tsx`), with the output in use as a solid accent row. The call stays
visible behind it, and an approval closes it (owner's choice, 2026-12-25). A long-pressed agent on
Agents opens the same kind of menu by its row (`components/PinMenu.tsx`); both share
`components/menu-surface.ts`.

## 11. Loading

No full-screen spinner during active call.

Use semantic state: Connecting, Working, Reconnecting.

Skeletons are for list/history loading, not calls.

## 12. Errors

Error component includes:

- concise title;
- one-sentence explanation;
- next action;
- optional diagnostic reference.

Avoid giant destructive visuals for recoverable conditions: the notice is a calm dark card, never a red box. A lost or slow connection says so in plain words with no reference, and a list that is already on screen stays there under one small line.

Calling time that runs out is not an error: the call ended, with when the time comes back and no reference.

## 13. Icons

Use one coherent icon family.

Do not mix emoji into primary controls.

Text glyphs standing in for icons count too. Known leftovers (audit 2026-11-12, not yet replaced): the file glyph and the multiplication-sign remove button in the chat attachment tray.

## 14. Touch targets

Meet platform accessibility minimums; call controls should exceed them comfortably.

App: 48 by 48 for anything tappable, counting hit slop. Site: 44 px tall for buttons and standalone links; links inside a sentence are exempt.

## 15. Safe areas

Honor status bar, cutouts, Android gesture area, and iPhone home indicator.

## 16. Keyboard/forms

Connection forms:

- keep active field visible;
- correct keyboard type;
- paste/password-manager friendly;
- secret field hidden by default;
- no secret echoed after save.

## 17. Accessibility contract

Every component has appropriate label, role, state, and focus behavior.

Waveform exposes a single semantic label such as “Agent speaking,” not decorative nodes.

## 18. Initial component inventory

```text
AppScreen
TopBar
AgentAvatar
AgentCard
PrimaryButton
SecondaryButton
IconButton
CallControl
StatusPill
VoiceOrb (call visualizer)
AgentActivityLabel
FormField
SecretField
ConnectionTestRow
InlineError
EmptyState
BottomSheet
ApprovalCard
DiagnosticReference
```

Do not build dozens of unused components in advance.

## 19. Performance rules

- profile before memoizing everything;
- avoid amplitude updates through app-wide state;
- virtualize lists;
- resize images;
- avoid huge shadows/blur during call;
- profile mid-tier Android hardware.

## 20. Design QA

For core screens verify:

- small phone;
- large phone;
- large text;
- offline/error;
- keyboard open;
- screen reader;
- reduced motion;
- slow device;
- rapid call-state changes.

## 21. The website

`apps/site` follows the same system through `assets/site.css`:

- every page uses that one stylesheet and the self-hosted fonts; no page keeps its own copy of the tokens;
- one solid cyan action per page; everything else is a quiet outline or a text link;
- lengths and breakpoints are in rem, so the browser's text size setting reflows the page. Check each change at 1440, 768, 375 and 320 px, and at 188 px (a 375 px phone with text at 200%): no sideways scroll;
- nothing sits on top of the film;
- keyboard order follows what is on screen: opening the phone menu moves to its first link.

## 22. Acceptance principle

If a beautiful animation introduces audio glitches, remove it.

Twring's most premium visual is a conversation that feels instant.
