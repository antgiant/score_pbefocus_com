# Third-party notices

Score Keeper bundles these libraries for passing scores with QR codes:

| Library | Version | License | File | License text |
| --- | --- | --- | --- | --- |
| [jsQR](https://github.com/cozmo/jsQR) | 1.4.0 | Apache-2.0 | `scripts/vendor/jsQR.js` | `licenses/jsqr/LICENSE` |
| [qrcode-generator](https://github.com/kazuhikoarase/qrcode-generator) | 1.4.4 | MIT | `scripts/vendor/qrcode-generator.js` | `licenses/qrcode-generator/LICENSE` |

Score Keeper also ships [Yjs](https://github.com/yjs/yjs) 13.6 with [lib0](https://github.com/dmonad/lib0) and [y-indexeddb](https://github.com/yjs/y-indexeddb) (MIT) in `scripts/yjs-bundle.min.js`; license texts are in `licenses/yjs/`, `licenses/lib0/` and `licenses/y-indexeddb/`.

jsQR is loaded only when scanning on a browser without built-in QR reading.
