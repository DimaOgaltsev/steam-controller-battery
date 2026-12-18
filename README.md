# Controller Battery for Steam

A [Millennium](https://steambrew.app) plugin that shows the battery level of your wireless
gamepads in the top bar of the **desktop** Steam client — the same compact indicator Steam
only shows in Big Picture mode.

<img src="docs/header.png" alt="Battery buttons in the Steam header: green, yellow, red and charging" width="260">

Each wireless gamepad gets its own small button left of the announcements button: half a
gamepad and a vertical battery.

| Charge | Battery colour |
|---|---|
| 50% and above | green |
| 20–49% | yellow |
| below 20% | red |
| 10% and below | red, blinking |
| charging | blue with a bolt |
| level not reported yet | grey with a question mark |

The gamepad half of the button has its own colour for each controller, tied to its serial
number: picked automatically the first time the pad is seen and kept across reconnects and
Steam restarts. You can pick your own, so you always know which pad is which.

Hover a button to see the gamepad's name, the end of its serial number and the exact
percentage. Wired gamepads are hidden, except a wireless pad put on a cable to charge.
Built-in handheld controllers (Steam Deck etc.) are not shown.

### Menu

<img src="docs/menu.png" alt="Gamepad menu: charge, colour swatches, Window on top, Controller settings" width="168" align="right">

Click a button to open its menu:

- the exact charge;
- the colour for this gamepad: one of 12 swatches or any colour from the picker;
- **Window on top** — show this pad in a small always-on-top window;
- **Controller settings…** — Steam's controller settings.

Colours can also be changed in Steam → Millennium → Plugins → Controller Battery.

<br clear="right">

### Window on top

<img src="docs/window.png" alt="Small always-on-top window with three gamepads and their charge" width="124" align="right">

A small window with the gamepads you ticked: icon, battery and percentage. It stays above
other windows, fades when the mouse isn't over it, and can be
dragged anywhere; its position is remembered. Gamepads that are turned off drop out of it,
and it hides itself until one of them is back on. ✕ closes it.

<br clear="right">

## How it works

The Steam client keeps a list of connected controllers with their battery level
(`window.ControllerStore`, the same data Big Picture's indicator uses). The plugin reads it
every 1.5 s and redraws the buttons. Some gamepads don't report battery over a USB dongle,
only over Bluetooth.

**PlayStation pads are read directly.** Over Bluetooth a DualSense or DualShock 4 starts in
a simple report mode that carries no battery data, and Steam then shows a placeholder 100%
(and may fall back to it whenever it re-reads its controller list). So on Windows the
plugin's backend (`backend/padhid.lua`, LuaJIT FFI over `hid.dll`) reads the battery
straight from the pad's HID reports every 5 s. If a pad is still in the simple mode, the
plugin switches it to the full mode by reading its calibration feature report, which is
what Steam, SDL and most games do anyway. The pad stays in that mode until it's turned off.

This can be turned off in Steam → Millennium → Plugins → Controller Battery
(**Wake up battery reporting on PlayStation pads**). While a pad is in the full mode, old
games that read it through DirectInput without Steam Input may stop seeing it until it's
turned off and on again.

Every change in the battery data is logged to `Steam/logs/controller_battery.txt`, which
helps when a level looks wrong.

The buttons are placed by finding the header's announcements button in Steam's React tree
(by its tooltip's localization key), falling back to the notifications bell. A big Steam
client update may break this; errors are logged to the console with the
`[ControllerBattery]` prefix.

## Install

Requirements: Windows or Linux, [Millennium](https://docs.steambrew.app/users/getting-started/installation)
3.4 or later, [Node.js](https://nodejs.org).

```sh
git clone https://github.com/DimaOgaltsev/steam-controller-battery.git
cd steam-controller-battery
npm install
npm run build -- --release
```

The build finds your Millennium install and drops `controller-battery-header.star` into
its plugins folder (`Steam/millennium/plugins` on Windows). Restart Steam, then enable
**Controller Battery** in Steam → Millennium → Plugins.

## Testing without a gamepad

In the SharedJSContext devtools console (see Millennium's developer docs):

```js
window.__cbhDemo = true   // four fake gamepads with different charge levels
window.__cbhDemo = false  // back to real data
```

## License

[MIT](LICENSE). Not affiliated with Valve or the Millennium project.
