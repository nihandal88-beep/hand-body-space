# Hand Body Space · WebXR (Meta Quest 3 + desktop)

There are two modes, and both work on desktop and on Quest 3:
- **HANDS → TENSILE**: your hands build a tensile membrane.
- **BODY → SPACE**: a figure's movement shapes a field of floating light.

The same link works in both places:

| Where | Hands come from | How it is drawn |
|---|---|---|
| Desktop, Chrome or Edge | webcam + MediaPipe Hand Landmarker (as before) | original 2D canvas |
| Meta Quest 3, Quest Browser | **native WebXR hand joints** (no webcam) | three.js, in immersive VR |

The site is static: no build step and no server. It runs directly from GitHub Pages.

## Türkçe hızlı kurulum

1. ZIP'i aç. github.com'da **+ → New repository** ile yeni bir depo oluştur (ör. `hand-body-space`), **Public** seç.
2. **uploading an existing file** linkine tıkla ve klasörün **içindeki** dosyaları sürükle: `index.html`, `js/`, `README.md`, `.nojekyll`. Sonra **Commit changes**.
3. **Settings → Pages → Deploy from a branch → main → /(root) → Save** yap. Birkaç dakika sonra çıkan `https://KULLANICI.github.io/hand-body-space/` linkini kopyala.
4. **Bilgisayar:** Linki Chrome'da aç ve START CAMERA'ya bas. **3D PREVIEW** düğmesi, VR sahnesini masaüstünde gösterir.
5. **Quest 3:**
   - Ayarlar → Hareket takibi → El takibi'ni aç ve kumandaları bırak.
   - Quest Browser'da aynı linki aç ve **ENTER VR · QUEST 3**'e bas.
   - Masa boyutundaki modelin üzerinde ellerini kullan.
   - Soldaki panele işaret parmağınla dokunarak mod, başlangıç formu, hareket, ölçek, yeniden ortalama ve VR'dan çıkış seçebilirsin.

## Hands in VR

The gesture rules are the same as on desktop. The same classifier runs on the 3D joints, with the same hysteresis and debounce.

| Gesture | Tensile mode | Body mode |
|---|---|---|
| Open hand | fingertips pull the light | fingertips pull the light |
| Fist → open | gather light, then release it | gather light, then release it |
| Pinch and hold in empty space | place a new point | – |
| Pinch a point | grab and move it (up = mast, down = anchor) | – |
| Grabbed point **pushed below the table** until it turns red, then release | delete the point (replaces "hold at frame edge", which only makes sense for a webcam frame) | – |
| Two-hand pinch | centre height and ring size | – |
| Two fists, held | collapse and restart | – |

**VR panel.** Poke the buttons with your index fingertip. They cover:
- **Mode:** HANDS→TENSILE / BODY→SPACE
- **Scale:** cycles 1:20 → 1:10 → 1:5 → 1:1
- **RECENTER:** puts the model in front of you again
- **EXIT VR**
- **Seeds and centre modes** (tensile)
- **Movements and auto sequence** (body)
- **RELATIONS** and **LIGHT** (particle count)

**Scale.**
- Tensile mode starts as a **1:20 table model**: an 18 m structure is about 0.9 m wide on the table.
- Body mode starts at **1:5**.
- At **1:1** you stand inside the structure, or next to the full-size figure.
- Head tracking is never scaled. Only the model is scaled, so your hands and head stay in real metres.

## How the conversion works

- **`index.html`** is the original app with small hooks added:
  - `XR` state, and a shared `classify()` for the webcam's 2D landmarks and the Quest's 3D joints
  - `readHandsXR()`, plus 3D point picking (4.5 cm reach) in place of 70 px screen picking
  - delete-below-table in place of delete-at-frame-edge
  - a `window.HBS` API for the XR layer
  - Enter VR and 3D Preview buttons

  Desktop behaviour is unchanged.
- **`js/xr.js`**:
  - reads the 25 Quest hand joints and maps them to the 21 MediaPipe points
  - converts them into simulation coordinates
  - drives the simulation from the XR frame loop (the page's normal animation loop pauses during immersive VR)
  - renders the membrane, light particles, relations, masts, cables, handles, figures, trail and your hands with three.js r170 (pinned CDN)

## Testing status

Tested here:
- The desktop page and the 3D preview render with no errors (headless Chrome).
- The XR hand pipeline was tested with simulated joint data: a pinch grabbed an anchor and raised it, and losing tracking released it.
- Conversion between the headset and the model was checked numerically.

**Not yet tested on a real Quest 3:**
- immersive VR start and exit
- real hand-joint gestures and how the thresholds feel
- panel poking
- frame rate with 1600 particles

If the frame rate is low, lower **LIGHT** on the panel or turn off **RELATIONS**.

## Files

```
index.html   app (desktop 2D + simulation), loads js/xr.js
js/xr.js     WebXR: Quest hand joints, three.js rendering, VR panel, 3D preview
.nojekyll    serve files as-is on GitHub Pages
```
