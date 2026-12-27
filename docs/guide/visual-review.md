# Review a design in use

Tell Main which subject, state and viewing distance matter. Ask for the result you want to see. A request for a browser game might say

> Keep the fox’s rust-red coat readable against the dusk forest during a sprint. Require a gameplay view in review. Check that sprinting actually changes the distance traveled.

Main can put a `View` item in a task’s Acceptance list when vision is available and the candidate can show that state on its own. Each marked item needs a passing visual check and a citation before the reviewer can approve it. Unmarked items follow the ordinary review process.

```text
Acceptance:
- View(phone): The quantity, total and purchase button fit without clipping.
- View(desktop): The order summary remains visible next to the item list.
- View(change): After adding an item, the count increases and the total changes.
- View(touch): Tapping the cart on a phone opens the summary and shows the total.
```

| Item | Evidence |
|---|---|
| `View(phone)` | Mobile emulation with a measured layout and full viewport up to 480 CSS pixels wide |
| `View(touch)` | Same phone page captured immediately before and after an emulated touch with a visible result |
| `View(desktop)` | Full viewport at least 1024 CSS pixels wide |
| `View(change)` | Same page and viewport, one frame before input and a visibly different frame afterward |
| `View(play)` | Ordinary gameplay after input, with two or more frames that show movement |
| `View(render)` | Full Blender inspection of the submitted model, including its turntable, material and wireframe views |

The reviewer receives a check number for each marked item. For example, the first item above uses `V1`. The reviewer captures the exact candidate with `workflow_review_view`, then passes the shot IDs in order to `workflow_image_check` with `expect` set to `V1`. NurelCode supplies the original requirement. A review of an unchanged view can reuse its recorded check. Open `/screens` to inspect the cited shots.

Use a separate behavior test for the actual effect of a control, collision or movement. For a result that relies on several tasks, ask Main to test the merged project. When vision or rendering is unavailable, the reviewer should report the missing evidence.

## Prepare a runnable candidate

Keep each review candidate runnable on its own. When tasks share an entry point, give it one owner. Integrate a new dependency before making the entry point depend on it. Missing scripts, images or styles can leave a fallback screen that looks plausible while the feature is broken.

For a static prototype, the built-in loopback preview supports a root `index.html` and direct links to sibling scripts, styles and images. Use `<img src="pilot.webp">` for a portrait or `<link rel="preload" as="image" href="pilot.webp">` for a canvas texture. Save the PNG, JPEG or WebP next to the page. Include the image in the revision under review. For backgrounds use a literal CSS path such as `url("skyline.png")`. Place resource tags before templates or complex SVG. Simple inline shape icons can precede scripts. For a larger app, configure a serve command with `nurelcode help testing`. Review the integrated project again after the branches merge.

## Test phone interactions

Include a viewport meta tag and check the measured width. A desktop layout rendered in a narrow window can behave differently from a phone layout with a coarse pointer.

For `View(touch)` or `View(change)`, capture one review view at width 390 and height 844 with `actions` set to `[{"type":"tap","selector":"#cart"}]`. Leave `frames` at one. NurelCode adds the before frame after scrolling the target into view. Both frames share a single browser session. Add a short wait after the tap if the transition needs time.

For `View(change)`, one phone tap ID shows a single transition. To check opening and closing the cart, take a second shot that repeats the first tap and adds a tap on the close button. Pass both shot IDs in order. For mouse or keyboard input, use two single-frame shots of the same page and viewport. Repeat all initial inputs in the second shot before adding the input under test.

Use the same `tap` action in `test/journey.json` and assert the resulting state. For a canvas control supply integer `x` and `y` coordinates instead of a selector. The browser enables mobile touch emulation before navigation and sends native touch events. This checks Chromium behavior. Device-specific features still need a physical phone.

## Verify the game a player will get

For `View(play)`, frame the subject during normal gameplay. Include its surroundings and the HUD so the reviewer can check whether the subject obscures an aiming point or covers a label. A passing vision report must locate a visible detail in every distinct gameplay image and identify a change. Repeated pixels reuse their observation. This check records what the reviewer saw. Test the underlying controls and rules separately.

To keep a reticle or phone control clear of an overlay, add `clearPoint` to a journey step’s `expect` alongside a visible or measured outcome.

```json
{
  "visible": ["#reticle"],
  "clearPoint": { "target": "#reticle", "obstacle": "#tool", "margin": 4 }
}
```

At that checkpoint the center of the target must be outside the obstacle’s transformed DOM box with at least the requested margin in CSS pixels. Replace `"target": "#reticle"` with `"point": [640, 360]` for a fixed viewport position. Each selector must match one visible element with a single box. A negative distance means the point is inside. Touching the edge fails even with the default zero margin.

Repeat the check at each important pose. A box can include transparent areas and ignores stacking order. Inspect screenshots for actual pixel coverage, clipping and objects drawn inside a canvas.

Keep enemy AI, collisions, damage and victory conditions active. A fixed seed
can make a replay repeatable. A test route that disables hazards can help
debug a scene, but it cannot establish that a player can beat the game.
Use the normal entry point for `View(play)` and the integrated journey.
Reviewers check the rules in the implementation and use real inputs to
verify the result. NurelCode rejects explicit test-mode switches such as
`?journey=1` for gameplay approval. A URL check alone cannot detect every
gameplay shortcut.

Try the quickest route to a win as well as the intended one. For example, if a top rank requires rescuing someone, check the result screen after skipping the rescue. Combine `"state":{"screen":"results"}` and `"forbid":{"rank":"S","rescues":0}` in the same journey step. The second check fails if both forbidden values match in a sample. Preserve alternate routes the design allows.

When a page exposes `window.__nurelPlay`, NurelCode checks its inline probe
and scripts linked directly in the built-in preview for common browser automation checks. A match leaves normal
gameplay unverified even if the requested state appears. Keep analytics
separate from the probe. Bundled external scripts and custom test switches
still require source review.
