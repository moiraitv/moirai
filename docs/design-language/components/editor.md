# Resource editors

[Handbook](../README.md) · [Live specimen](../index.html?family=editor) · [Full layout](../images/layouts/editor.png)

![Resource editors specimen board](../images/specimens/editor.png)

## Current UI baseline

Preserve the current channel-editor grouping and the resource action bar: Delete at left, two-step Reset and Save/Close at right. A valid pending draft enables Save; no pending draft exposes Close. SettingsSaveFooter remains Save-based and does not inherit this Close behavior.

Source owners: [ResourceEditorTitle.vue](../../../apps/web/src/components/ResourceEditorTitle.vue), [ChannelsPage.vue](../../../apps/web/src/views/ChannelsPage.vue), [ResourceEditorActionBar.vue](../../../apps/web/src/components/ResourceEditorActionBar.vue).

Apply [the current-UI mapping and reviewed unifications](../docs/current-ui.md) before the component parameters below. Radii use the permanent 2 / 4 / 6 / 8px scale for small / control / panel / dialog corners.

## Purpose and anatomy

A resource editor owns a saveable draft, captured baseline, validity, pending work and dismissal. Its header identifies the resource, its body groups related fields, and its persistent bottom bar owns destructive and save actions. The prototype owns local in-memory values only.

## Parameters and composition

| Section | Standard                                                                               | Ownership                                              |
| ------- | -------------------------------------------------------------------------------------- | ------------------------------------------------------ |
| Surface | 820px max width, 8px radius, control border, dialog shadow                             | Bounded to dynamic viewport                            |
| Header  | 24px inset, 24/32px title, top-right 42px close                                        | Resource name, name editing, context and related actions |
| Body    | 24px inset / section gaps, 16px field gaps                                             | Only this region scrolls                               |
| Columns | Channel Number / Group row; feature-owned sections below; one column at ≤600px         | Identity first, then behavior, then advanced choices   |
| Footer  | 16px vertical / 24px horizontal inset, raised surface, top divider                     | Delete at left; Help, Reset, then Save/Close at right         |
| Phone   | 8px outer gutter, 16px content inset, 12px action inset                                | 44px targets; delete row above Help/Reset/Save if needed |

## Title-bar naming

Use the title bar as the single place to name or rename a standalone resource that owns an editable name. Place a 16px pencil beside a native text input in title typography. At rest the input blends into the header. Hover and focus reveal its field boundary, and keyboard focus uses the standard focus ring. Give it an accessible name such as “Name” and label the dialog from a visually hidden heading that reflects the current draft name. Use the editor’s task title as the placeholder and accessible heading while the draft name is blank.

Apply the editor’s normal validation, Save, Reset, and dismissal behavior to the name. Show the name as a plain heading for protected items and retain the editor’s existing Duplicate action. Use a plain contextual heading when an editor does not own the displayed name, such as a Channel Schedule. Name fields for nested resources stay with their own forms.

Let the input shrink as the header narrows so Close and other header controls stay reachable. Truncate long names with an ellipsis at rest. While editing, scroll the text horizontally with the caret. Plain headings can wrap.

## Contextual help in the footer

When a title-bar name editor has contextual help, put the question-mark button immediately to the left of Reset in the persistent footer. Give it a 44px target, a 20px glyph, and a topic-specific “Help with …” accessible label. Keep Help in the same action group on phones and available while the editor loads. In a protected view, place Help before Duplicate. Closing the help drawer restores focus to the button and preserves the draft.

## Draft state contract

Capture the baseline when the editor opens or a save succeeds. Enable Reset only when the draft differs. On preset editors, show Add for a new or duplicated draft, Save for changes to a saved resource, and Close for an unchanged saved resource. Enable Add and Save only when valid. During conflicting work disable the commit and Reset actions and retain the draft. On save failure keep the editor open and show a persistent contextual error. Successful saves update the baseline and show a dismissible toast.

Reset first changes to a checkmark plus “Reset” in caution styling, with the accessible name “Confirm reset channel draft” and `aria-pressed="true"`; the second activation restores the baseline. Cancel arming with blur, Escape, outside interaction, another armed action or 5 seconds. Cancellation restores the original label and `aria-pressed="false"`. Reset restores select, numeric, text and checkbox values together.

The close icon, backdrop dismissal and Escape all call the same guard. A clean draft closes directly. Production editors preserve recoverable drafts locally; closing or reloading can proceed when that retention succeeds. Unsafe drafts follow the owning Save/Discard/Cancel confirmation flow, and a storage failure remains visible. Settings retains its existing unsaved-change guard. The in-memory gallery opens “Discard unsaved changes?” for a dirty draft; Keep editing preserves all values and returns focus, while Discard closes. Permanent Delete remains available with an invalid or dirty draft and opens its own resource-specific modal. On cancellation preserve the draft. On confirmation deletion discards the draft as part of removing the resource.

## Accessibility and edge behavior

Label the dialog from its heading and use proper field labels and described errors. Focus the title field when opening a new draft, including a duplicate. When opening a saved resource for editing, focus the dialog and keep the title field in the regular tab order. If a new draft takes time to load, keep any focus the user has already moved. Keep focus within the modal and return it to the opening action. At small heights the body scrolls while the header and footer actions remain reachable. The mobile scrolled screenshot demonstrates this relationship.

## Working prototype boundary

The live example exercises dirty tracking, validity, reset arming, guarded dismissal, deletion confirmation, baseline updates and success notifications. It does not persist to the app, execute asynchronous saving, simulate server conflicts or validate full channel domain constraints. Other resource types follow the same presentation and ownership rules; their fields come from their own contracts. See [shared behavior](../docs/behavior.md).

All numeric values are CSS pixels at the default root size unless expressed in rem. Exact token values are indexed in [the token reference](../docs/tokens.md).

See the [dirty-draft confirmation](../images/specimens/discard-confirmation.png) and
[permanent deletion confirmation](../images/specimens/delete-confirmation.png) for the two distinct
modal decisions.

Two-step Reset preserves its unarmed size, shape and position. A longer confirmation label must not
shift Save / Close or resize the footer. The full accessible confirmation name remains available even
when only a checkmark fits visually; see [actions](actions.md).

## Channel section contracts

| Section                   | Current controls and conditions                                                                                                                                             |
| ------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Identity                  | Editable Name and enabled switch in the header; Number and Group suggestions in the body; Help in the footer                                                                  |
| Schedule                  | Manage Layered Schedule only when an existing channel has no pending draft; otherwise disabled with a save-first explanation                                                |
| Logo                      | Choose Image, current/selected image, crop workspace and pixel size, Choose Another, two-step removal; PNG on save and configured size cap                                  |
| Subtitles                 | Off / Prefer default / Any matching track / Forced only; language and title rules hidden while Off; specific rules reveal language combobox or title text                   |
| Presentation              | Burn/Convert and Subtitle fonts folder, within Subtitles                                                                                                                    |
| Check against media       | Preview library/search and selected video; Program variant additionally owns preview channel/ancestor context; metadata-only evaluation                                     |
| Music video credits       | Independent switch and required Credit template when enabled; Burn while enabled, retained Convert preference                                                               |
| Audio selection           | Preferred language code and Preferred audio title, with language-code and partial-title guidance                                                                            |
| Encoding profile          | Audio and video settings selector; Manage Encoding Profiles; linked settings read-only, Custom exposes editable Video/Audio controls and acceleration/loudness dependencies |
| Guide template override   | XMLTV layout, default/unavailable states, Manage Guide Templates                                                                                                            |
| Channel fallback override | Effective fallback status, replacement-file selection, remove-on-save and persistent load/validation failures                                                               |

[Actual crop workspace](../images/source-audit/channel-logo-crop.png) is source comparison evidence,
not a redesigned cropper. The standalone guide demonstrates native file selection and the current
section/control geometry; crop manipulation, media probes, encoding diagnostics and actual track
checks stay with their application owners. Full encoding field names and conditions follow
EncodingSettingsEditor; no Frame rate or MPEG-2 option is introduced by this guide.

The Channel editor preserves its source presentation: vertical Schedule label/action, bordered logo
picker with PNG/size guidance, framed Subtitles/Audio/Encoding fieldsets, and 48px circular disclosure
icons beside title/subtitle text and a trailing chevron. Channel disclosure frames are distinct from
bezel-free Settings heading icons. Policy cards have a compact 114px minimum; the Off fixture keeps
selection rules hidden and Presentation open. The permanent corner scale and shared subtle finishes apply.
