# Third-party notices

The MIT license at the repository root applies to original Live Canvas source and demo artwork. It does not relicense the dependencies installed by pnpm.

| Dependency                | License / terms                                                                                          |
| ------------------------- | -------------------------------------------------------------------------------------------------------- |
| tldraw and @tldraw/assets | [tldraw SDK license](https://tldraw.dev/community/license); production requires a separate valid license |
| Electron                  | [MIT and bundled third-party notices](https://github.com/electron/electron/blob/main/LICENSE)            |
| React / React DOM         | [MIT](https://github.com/facebook/react/blob/main/LICENSE)                                               |
| Vite                      | [MIT](https://github.com/vitejs/vite/blob/main/LICENSE)                                                  |
| TypeScript                | [Apache 2.0](https://github.com/microsoft/TypeScript/blob/main/LICENSE.txt)                              |
| Playwright                | [Apache 2.0](https://github.com/microsoft/playwright/blob/main/LICENSE)                                  |
| electron-builder          | [MIT](https://github.com/electron-userland/electron-builder/blob/master/LICENSE)                         |
| Prettier                  | [MIT](https://github.com/prettier/prettier/blob/main/LICENSE)                                            |

Keep the tldraw attribution and license checks intact. The repository includes no tldraw license key or bundled SDK distribution. Its screenshots retain visible attribution.

The [pnpm patch for @tldraw/editor](patches/@tldraw__editor@5.4.2.patch) caches unchanged canvas shape elements and is subject to the [tldraw 5.4.2 license](licenses/tldraw-5.4.2.txt). Live Canvas installer builds include that license in their resources. Inspect installed package license files for the other dependencies' complete notices when making your own distribution.

The tldraw attribution artwork in `docs/demos/assets/tldraw.png` comes from the installed SDK and remains subject to its original terms; it is not original MIT-licensed demo artwork.
