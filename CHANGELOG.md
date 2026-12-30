# Changelog

## [0.3.29](https://github.com/jessemaxh/GlanceTerm/compare/v0.3.28...v0.3.29) (2026-12-30)


### Bug Fixes

* **ai-sidebar:** treat Claude's Yield tool as known ([#182](https://github.com/jessemaxh/GlanceTerm/issues/182)) ([d259dce](https://github.com/jessemaxh/GlanceTerm/commit/d259dce27de2f648f331ce8a627071c957180630))
* **auto-resume:** stop adding --no-daemon to codex replays ([#184](https://github.com/jessemaxh/GlanceTerm/issues/184)) ([2d5dd58](https://github.com/jessemaxh/GlanceTerm/commit/2d5dd58f435cb5a0457aaf4e2c206a366a6e9f20))

## [0.3.28](https://github.com/jessemaxh/GlanceTerm/compare/v0.3.27...v0.3.28) (2026-12-26)


### Bug Fixes

* **updater:** stop re-staging a downloaded macOS update until restart ([#180](https://github.com/jessemaxh/GlanceTerm/issues/180)) ([3ec55b8](https://github.com/jessemaxh/GlanceTerm/commit/3ec55b8081bbebe62896906ef7b35ad1960127ef))

## [0.3.27](https://github.com/jessemaxh/GlanceTerm/compare/v0.3.26...v0.3.27) (2026-12-25)


### Features

* **sidebar:** codex status from its own terminal output (OSC 7501) + opt-in thread-id routing ([#178](https://github.com/jessemaxh/GlanceTerm/issues/178)) ([d973cbc](https://github.com/jessemaxh/GlanceTerm/commit/d973cbc4787f22c9378f4a877f7db5dffac56905))

## [0.3.26](https://github.com/jessemaxh/GlanceTerm/compare/v0.3.25...v0.3.26) (2026-12-22)


### Features

* **sidebar:** badge codex questions to the user ([#176](https://github.com/jessemaxh/GlanceTerm/issues/176)) ([06a72ff](https://github.com/jessemaxh/GlanceTerm/commit/06a72fffd623f64913f80c2a015aaa4a5a5bb3d2))


### Bug Fixes

* **sidebar:** resume codex into the server that holds it, show resumed model early ([#174](https://github.com/jessemaxh/GlanceTerm/issues/174)) ([786d101](https://github.com/jessemaxh/GlanceTerm/commit/786d101fd53e4cdaee54d0ab7589ff2002e676f8))

## [0.3.25](https://github.com/jessemaxh/GlanceTerm/compare/v0.3.24...v0.3.25) (2026-12-22)


### Bug Fixes

* **perf:** stop terminal title spinners from stalling typing ([#172](https://github.com/jessemaxh/GlanceTerm/issues/172)) ([a85955f](https://github.com/jessemaxh/GlanceTerm/commit/a85955f3ea9ec4a6cd7362d673b19fa4ed4e59b6))
* **sidebar:** route codex hooks from its shared background server by session id ([#171](https://github.com/jessemaxh/GlanceTerm/issues/171)) ([748c2a3](https://github.com/jessemaxh/GlanceTerm/commit/748c2a32911c2cb9abb1cada8fad3df32ffb37ee))

## [0.3.24](https://github.com/jessemaxh/GlanceTerm/compare/v0.3.23...v0.3.24) (2026-12-18)


### Bug Fixes

* **sidebar:** a subagent waiting long on its own shell stays working, and ended monitors leave the badge ([#170](https://github.com/jessemaxh/GlanceTerm/issues/170)) ([60b3d9b](https://github.com/jessemaxh/GlanceTerm/commit/60b3d9b781d867cde8d572264bdcddaf183eb34e))
* **sidebar:** a subagent waiting on its own background shell stays counted ([#168](https://github.com/jessemaxh/GlanceTerm/issues/168)) ([7783a3a](https://github.com/jessemaxh/GlanceTerm/commit/7783a3ae4ba1fd36a2822da3bc5e6cb6d27ac1d1))
* **sidebar:** follow a conversation Claude forked into a background session ([#169](https://github.com/jessemaxh/GlanceTerm/issues/169)) ([44bbfe0](https://github.com/jessemaxh/GlanceTerm/commit/44bbfe0ac8b4ff68eb874301b71ed3f162624498))
* **sidebar:** say "1 needs you" for a single waiting tab ([#166](https://github.com/jessemaxh/GlanceTerm/issues/166)) ([d4282d1](https://github.com/jessemaxh/GlanceTerm/commit/d4282d12aa0bf7c611123c185bf8d29735729b10))

## [0.3.23](https://github.com/jessemaxh/GlanceTerm/compare/v0.3.22...v0.3.23) (2026-12-17)


### Features

* **sidebar:** tabs that need you are counted on the Dock and toolbar badge ([#160](https://github.com/jessemaxh/GlanceTerm/issues/160)) ([ed4c62f](https://github.com/jessemaxh/GlanceTerm/commit/ed4c62ffe3d5330efc795c776eb71d012eb0bad8))

## [0.3.22](https://github.com/jessemaxh/GlanceTerm/compare/v0.3.21...v0.3.22) (2026-12-14)


### Bug Fixes

* **sidebar:** running agents stay counted, and ended ones are cleared ([#158](https://github.com/jessemaxh/GlanceTerm/issues/158)) ([180d1e9](https://github.com/jessemaxh/GlanceTerm/commit/180d1e9e93b047791d562e241632a8d5b2549982))

## [0.3.21](https://github.com/jessemaxh/GlanceTerm/compare/v0.3.20...v0.3.21) (2026-12-14)


### Bug Fixes

* **sidebar:** tab no longer stays working after a foreground agent finishes ([#156](https://github.com/jessemaxh/GlanceTerm/issues/156)) ([0e938d5](https://github.com/jessemaxh/GlanceTerm/commit/0e938d54efda7edaed302d70cbea86c19294fdc3))

## [0.3.20](https://github.com/jessemaxh/GlanceTerm/compare/v0.3.19...v0.3.20) (2026-12-13)


### Features

* **remote:** a new device must be allowed on the Mac before it can connect ([#154](https://github.com/jessemaxh/GlanceTerm/issues/154)) ([2dcdb37](https://github.com/jessemaxh/GlanceTerm/commit/2dcdb3706c76a20704573760ef34aa713c756c1b))


### Bug Fixes

* **sidebar:** tab no longer stays working after Esc interrupts the agent ([#153](https://github.com/jessemaxh/GlanceTerm/issues/153)) ([1a44955](https://github.com/jessemaxh/GlanceTerm/commit/1a449558cc0ca629958836cc3bc411909ae4d7ec))
* **updater:** menu update check shows when the update is ready and offers a restart ([#151](https://github.com/jessemaxh/GlanceTerm/issues/151)) ([b86b2da](https://github.com/jessemaxh/GlanceTerm/commit/b86b2da45eb0f2537d5552cbac890fa746a117f5))
* **updater:** update dialogs no longer freeze every terminal while open ([#155](https://github.com/jessemaxh/GlanceTerm/issues/155)) ([5d04751](https://github.com/jessemaxh/GlanceTerm/commit/5d047516b9c5ab9b8f8b253f3dafa97bbbd84a1f))

## [0.3.19](https://github.com/jessemaxh/GlanceTerm/compare/v0.3.18...v0.3.19) (2026-12-12)


### Features

* **remote:** view and control GlanceTerm tabs from a browser (LAN + Tailscale) ([#144](https://github.com/jessemaxh/GlanceTerm/issues/144)) ([66e4130](https://github.com/jessemaxh/GlanceTerm/commit/66e41308b569a2284629854127049f63de321693))


### Bug Fixes

* **auto-resume:** never replay into a tab that re-attached to a live pty ([#146](https://github.com/jessemaxh/GlanceTerm/issues/146)) ([028505a](https://github.com/jessemaxh/GlanceTerm/commit/028505ad8413a224fcd2ed5932f74237ec6a4a16))
* **perf:** restart the GPU process when a renderer's compositor spins ([#147](https://github.com/jessemaxh/GlanceTerm/issues/147)) ([cde83b5](https://github.com/jessemaxh/GlanceTerm/commit/cde83b5df1510b7ab1471c25db9286baf118bd88))
* **pty:** keep truePID on the shell instead of descending into running programs ([#148](https://github.com/jessemaxh/GlanceTerm/issues/148)) ([addac67](https://github.com/jessemaxh/GlanceTerm/commit/addac678e6c9c33444c6b9201eebd2651c9e3951))
* **sidebar:** follow a tab's session after Claude moves it to the background ([#142](https://github.com/jessemaxh/GlanceTerm/issues/142)) ([f0205f8](https://github.com/jessemaxh/GlanceTerm/commit/f0205f8dc62de2423d954da90df169e8c6e4351c))
* **terminal:** recover the WebGL renderer after a GPU context loss ([#145](https://github.com/jessemaxh/GlanceTerm/issues/145)) ([6b9680a](https://github.com/jessemaxh/GlanceTerm/commit/6b9680a51ba8ae5a6f1653a4962b582c60a7adce))

## [0.3.18](https://github.com/jessemaxh/GlanceTerm/compare/v0.3.17...v0.3.18) (2026-11-13)


### Bug Fixes

* detect an agent restarted in a tab after a window reload ([#140](https://github.com/jessemaxh/GlanceTerm/issues/140)) ([61b7cd8](https://github.com/jessemaxh/GlanceTerm/commit/61b7cd8f82fbe9bac49edbf1369f658d9b449256))

## [0.3.17](https://github.com/jessemaxh/GlanceTerm/compare/v0.3.16...v0.3.17) (2026-11-07)


### Bug Fixes

* show the update-ready prompt at most once a day ([#138](https://github.com/jessemaxh/GlanceTerm/issues/138)) ([37d9bd1](https://github.com/jessemaxh/GlanceTerm/commit/37d9bd17652c507e7ae553cef9157e84393e3af5))

## [0.3.16](https://github.com/jessemaxh/GlanceTerm/compare/v0.3.15...v0.3.16) (2026-11-05)


### Bug Fixes

* **sidebar:** count a subagent that its own background task woke after it stopped ([#136](https://github.com/jessemaxh/GlanceTerm/issues/136)) ([eb9b93f](https://github.com/jessemaxh/GlanceTerm/commit/eb9b93fb2ee9ec7dd88d4516c2e7196248376019))

## [0.3.15](https://github.com/jessemaxh/GlanceTerm/compare/v0.3.14...v0.3.15) (2026-11-05)


### Bug Fixes

* **sidebar:** stop the false "hook output changed" notice, and let notices expire ([#134](https://github.com/jessemaxh/GlanceTerm/issues/134)) ([0123e1c](https://github.com/jessemaxh/GlanceTerm/commit/0123e1cb71e1d213d5aa74ebe30806c0b935c42a))

## [0.3.14](https://github.com/jessemaxh/GlanceTerm/compare/v0.3.13...v0.3.14) (2026-10-08)


### Bug Fixes

* **hooks:** always drain stdin so the agent's write never hits a closed pipe ([#131](https://github.com/jessemaxh/GlanceTerm/issues/131)) ([a15de8a](https://github.com/jessemaxh/GlanceTerm/commit/a15de8a1a54cce25da2458a54b0684a14e3150d5))
* **sidebar:** ignore hook events from a nested claude ([#133](https://github.com/jessemaxh/GlanceTerm/issues/133)) ([b9cb7f6](https://github.com/jessemaxh/GlanceTerm/commit/b9cb7f6ea8a62da6ca05bdf607c9bbae99cfbd8b))

## [0.3.13](https://github.com/jessemaxh/GlanceTerm/compare/v0.3.12...v0.3.13) (2026-10-07)


### Features

* **sidebar:** show a footer notice when Claude's hook output changes ([#129](https://github.com/jessemaxh/GlanceTerm/issues/129)) ([15699f7](https://github.com/jessemaxh/GlanceTerm/commit/15699f772eb724f53fdc2d1ad0f17d05bd23152c))

## [0.3.12](https://github.com/jessemaxh/GlanceTerm/compare/v0.3.11...v0.3.12) (2026-10-07)


### Bug Fixes

* **hooks:** count re-woken subagents again, and log [drift] on hook format changes ([#127](https://github.com/jessemaxh/GlanceTerm/issues/127)) ([9729990](https://github.com/jessemaxh/GlanceTerm/commit/972999077d7849a5906fcbd19e638880038dcc32))

## [0.3.11](https://github.com/jessemaxh/GlanceTerm/compare/v0.3.10...v0.3.11) (2026-10-04)


### Bug Fixes

* **sidebar:** show the model a mid-session /model switch selected ([#125](https://github.com/jessemaxh/GlanceTerm/issues/125)) ([e48f65a](https://github.com/jessemaxh/GlanceTerm/commit/e48f65af9fbc2d4aac14fe6e2075e02627a8f11c))

## [0.3.10](https://github.com/jessemaxh/GlanceTerm/compare/v0.3.9...v0.3.10) (2026-09-22)


### Bug Fixes

* **usage:** count Claude subagent tokens, which were silently missing ([#118](https://github.com/jessemaxh/GlanceTerm/issues/118)) ([9b9ef61](https://github.com/jessemaxh/GlanceTerm/commit/9b9ef6159810c71bd0986a7fc717b27e482e53aa))
* **usage:** read transcripts in chunks so big sessions keep reporting tokens ([#120](https://github.com/jessemaxh/GlanceTerm/issues/120)) ([94c1e0c](https://github.com/jessemaxh/GlanceTerm/commit/94c1e0c89ab76a73502fdf4fcb0df7ca8dcdf933))

## [0.3.9](https://github.com/jessemaxh/GlanceTerm/compare/v0.3.8...v0.3.9) (2026-08-02)


### Features

* **sidebar:** track harness Workflow agents and show a workflow chip ([#114](https://github.com/jessemaxh/GlanceTerm/issues/114)) ([ea88d7e](https://github.com/jessemaxh/GlanceTerm/commit/ea88d7e8777a1d93d855a992e9f14c2843c6ead6))

## [0.3.8](https://github.com/jessemaxh/GlanceTerm/compare/v0.3.7...v0.3.8) (2026-07-17)


### Bug Fixes

* **update:** install macOS updates in place to avoid the admin-helper prompt ([#112](https://github.com/jessemaxh/GlanceTerm/issues/112)) ([bdcfa61](https://github.com/jessemaxh/GlanceTerm/commit/bdcfa6170d0aaa0b31331799ed4f5f2d6312eff4))

## [0.3.7](https://github.com/jessemaxh/GlanceTerm/compare/v0.3.6...v0.3.7) (2026-07-13)


### Bug Fixes

* **build:** exclude test files from the ai-sidebar typings build ([#109](https://github.com/jessemaxh/GlanceTerm/issues/109)) ([134628b](https://github.com/jessemaxh/GlanceTerm/commit/134628b9833e499ad5ecc4aa4b4359c0ef3eff28))

## [0.3.6](https://github.com/jessemaxh/GlanceTerm/compare/v0.3.5...v0.3.6) (2026-07-13)


### Features

* **update:** notify + browser DMG download on macOS, never ShipIt (no admin prompt) ([#107](https://github.com/jessemaxh/GlanceTerm/issues/107)) ([a88148c](https://github.com/jessemaxh/GlanceTerm/commit/a88148cef09ee31819f36f61ddf7de7ac5b8800c))

## [0.3.5](https://github.com/jessemaxh/GlanceTerm/compare/v0.3.4...v0.3.5) (2026-07-09)


### Features

* **app:** add "Check for Updates…" to the macOS app menu under About ([#104](https://github.com/jessemaxh/GlanceTerm/issues/104)) ([53d44fd](https://github.com/jessemaxh/GlanceTerm/commit/53d44fde905510982734111394af71f253d2753e))


### Bug Fixes

* **worktree:** name isolated dirs readably instead of percent-escaping them ([#105](https://github.com/jessemaxh/GlanceTerm/issues/105)) ([0a6a27b](https://github.com/jessemaxh/GlanceTerm/commit/0a6a27b8493061047d539c2b96de84df977e2af4))

## [0.3.4](https://github.com/jessemaxh/GlanceTerm/compare/v0.3.3...v0.3.4) (2026-07-06)


### Features

* **ai-sidebar:** right-click "Reset agent status" to clear a stuck row ([#100](https://github.com/jessemaxh/GlanceTerm/issues/100)) ([b8e5ad4](https://github.com/jessemaxh/GlanceTerm/commit/b8e5ad46b22b4f5df702ffd2acb078c3517dd819))


### Bug Fixes

* **ai-sidebar:** worktree isolation fails on a workspace of linked worktrees ([#102](https://github.com/jessemaxh/GlanceTerm/issues/102)) ([03e5da0](https://github.com/jessemaxh/GlanceTerm/commit/03e5da084d01cfd33fa9a30fdec7d4a1506ffe82))
* **build:** ship the inset/rounded macOS icon by default ([#103](https://github.com/jessemaxh/GlanceTerm/issues/103)) ([c4557f6](https://github.com/jessemaxh/GlanceTerm/commit/c4557f67a6ffd619be1c0ff0c0f8ae94b6a08302))

## [0.3.3](https://github.com/jessemaxh/GlanceTerm/compare/v0.3.2...v0.3.3) (2026-07-03)


### Bug Fixes

* **sidebar:** count SendMessage-resumed background subagents in the in-flight badge ([#94](https://github.com/jessemaxh/GlanceTerm/issues/94)) ([e83e065](https://github.com/jessemaxh/GlanceTerm/commit/e83e0657f5539799195329c2ae5276fa05bf803c))
* **sidebar:** stop the model chip sticking on a subagent's model ([#97](https://github.com/jessemaxh/GlanceTerm/issues/97)) ([5179aa7](https://github.com/jessemaxh/GlanceTerm/commit/5179aa74a4c183d9a6dbaf3f794a9df2748e0526))

## [0.3.2](https://github.com/jessemaxh/GlanceTerm/compare/v0.3.1...v0.3.2) (2026-06-26)


### Features

* **sidebar:** remote-tab-awareness — connection chip for remote tabs ([06caf3b](https://github.com/jessemaxh/GlanceTerm/commit/06caf3bd501951c022b3678d085d45b759bcc990))

## [0.3.1](https://github.com/jessemaxh/GlanceTerm/compare/v0.3.0...v0.3.1) (2026-06-26)


### Bug Fixes

* **build:** stop bundling npm@6's https-proxy-agent@2 into plugins (0.3.0 splash hang) ([c8902f8](https://github.com/jessemaxh/GlanceTerm/commit/c8902f8c7656d89e2a9d349c4b8613f4a6dca889))

## [0.3.0](https://github.com/jessemaxh/GlanceTerm/compare/v0.2.0...v0.3.0) (2026-06-26)


### Features

* **updater:** GitHub-driven in-app auto-update ([aa45519](https://github.com/jessemaxh/GlanceTerm/commit/aa45519f131c5aae6ead26ab43b03b0d0bcd3987))


### Bug Fixes

* **updater:** address second adversarial review (real defects) ([9f6f4c8](https://github.com/jessemaxh/GlanceTerm/commit/9f6f4c86f68d860c473823a6827f00b3b016bfa1))
* **updater:** distinguish integrity errors from benign network errors ([bfcffab](https://github.com/jessemaxh/GlanceTerm/commit/bfcffab032d7c2c9b6e15db886e2e81ee28cc295))
* **updater:** feed/upload ordering + lint (review) ([c6318cc](https://github.com/jessemaxh/GlanceTerm/commit/c6318cc1c769ff8e559b82634f4abafb7b658454))
* **updater:** make auto-update actually work + harden (review fixes) ([e45f5df](https://github.com/jessemaxh/GlanceTerm/commit/e45f5df54742be5eec2fb934973901baa4b1330a))


### Miscellaneous Chores

* release 0.3.0 ([c0abcfa](https://github.com/jessemaxh/GlanceTerm/commit/c0abcfa2f62d879464c225337c0be1131cbd6a36))

## [0.2.0](https://github.com/jessemaxh/GlanceTerm/compare/v0.1.2...v0.2.0) (2026-06-23)


### Features

* **ai-sidebar:** add "Open agent in worktree" to the sidebar row menu ([2dce21e](https://github.com/jessemaxh/GlanceTerm/commit/2dce21efcdd0b0872d9aeac34274114d049a713f))
* **ai-sidebar:** worktree — auto-launch the agent + reclaim inner-pane closes ([49dfffc](https://github.com/jessemaxh/GlanceTerm/commit/49dfffc1c4667900f7bf885beb912160dbd018b3))
* **ai-sidebar:** worktree P2 — persistence + startup re-attach & reaper ([c175d9d](https://github.com/jessemaxh/GlanceTerm/commit/c175d9d768a32f44935eef9b2c1fb473e8039e2e))
* **ai-sidebar:** worktree P2 — repo picker, branch badge, auto-cleanup on close ([918f0d3](https://github.com/jessemaxh/GlanceTerm/commit/918f0d305c26ffcea90e64817d2394016c162ac7))
* **ai-sidebar:** worktree P2c — manager panel (list + remove orphans) ([783727a](https://github.com/jessemaxh/GlanceTerm/commit/783727af0be903c9bb75da816100ff5506718774))
* **ai-sidebar:** worktree UI — "Open agent in worktree…" command (first cut) ([a13107e](https://github.com/jessemaxh/GlanceTerm/commit/a13107ea882ff8ce14c4bfa393642862df499cb4))
* **ai-sidebar:** worktree-isolation engine (multi-repo git ops) ([bd9805b](https://github.com/jessemaxh/GlanceTerm/commit/bd9805b91ae26a238472e47a33f4e7085ffa76f6))
* opt-in pty-exit diagnostic to catch vanishing tabs (flag-gated) ([6d2b3fc](https://github.com/jessemaxh/GlanceTerm/commit/6d2b3fcd73d437aacce6198d266071a0a890d5c9))


### Bug Fixes

* **ai-sidebar:** clear the unread badge when a ready tab resumes working ([308aea0](https://github.com/jessemaxh/GlanceTerm/commit/308aea03a212b8061c675fceb12bef62267ae82b))
* **ai-sidebar:** close the residual worktree rm landmine (1-level isolatedRoot) ([850ef0f](https://github.com/jessemaxh/GlanceTerm/commit/850ef0f00af9590c6f20627d29426205aaa6b0a1))
* **ai-sidebar:** pin SVG dimensions so the footer doesn't deform after a relayout ([0dd9c87](https://github.com/jessemaxh/GlanceTerm/commit/0dd9c87a90867ffa457efe0abae6415c9f2ae1f2))
* **ai-sidebar:** revert transcript subagent-reconcile (it cleared running bg agents) ([1eff180](https://github.com/jessemaxh/GlanceTerm/commit/1eff180ff31c835bc4f871f9a565772cbb44c510))
* **ai-sidebar:** show "Open agent in worktree" on the TAB HEADER too ([a34b520](https://github.com/jessemaxh/GlanceTerm/commit/a34b520b07ff7a83855285de0d2d18ae74da27a4))
* **ai-sidebar:** worktree — DI startup crash + split-pane worktree deletion (2 HIGH) ([9c97ac6](https://github.com/jessemaxh/GlanceTerm/commit/9c97ac65862d51d6c0a70dd80277226907d1dd62))
* **ai-sidebar:** worktree — removeSet rm-failure + isInUse tri-state (review) ([990dfe7](https://github.com/jessemaxh/GlanceTerm/commit/990dfe74da4824a374a8fa19c928fbcfcacc48e1))
* **ai-sidebar:** worktree — single-repo rollback safety + don't mount unselected repos ([830929c](https://github.com/jessemaxh/GlanceTerm/commit/830929c3038426802824e48927c6a09a76ecc52c))
* **ai-sidebar:** worktree engine — non-force removeSet must not fs.rm protected work (self-review) ([5c9151f](https://github.com/jessemaxh/GlanceTerm/commit/5c9151f7806fc3f99ed425c1e6489850a551973c))
* **ai-sidebar:** worktree engine — remaining review findings (symlink/lock/lstat/etc.) ([999bd0e](https://github.com/jessemaxh/GlanceTerm/commit/999bd0eeeff291abb9529d6aa3b0a08dc2f0e0fe))
* **ai-sidebar:** worktree engine — unique isolated dir + SHA base anchor (review) ([9336bbf](https://github.com/jessemaxh/GlanceTerm/commit/9336bbf23ad73b80379b8e9c32a60c039e061126))
* **ai-sidebar:** worktree engine review fixes (branch safety, single-repo layout) ([401a99e](https://github.com/jessemaxh/GlanceTerm/commit/401a99e77173b7b157ca3dda7291428aae36d39f))
* **ai-sidebar:** worktree manager — isInUse lsof exit-1 + remove() concurrency ([83754c7](https://github.com/jessemaxh/GlanceTerm/commit/83754c7318a8e3f7ba3ca8e24652adc393fa3249))
* **ai-sidebar:** worktree manager — never delete an in-use worktree (review) ([c5d0483](https://github.com/jessemaxh/GlanceTerm/commit/c5d04835312b740988142104a5a1860f10e7418b))
* **ai-sidebar:** worktree P2 review — close the reaper/persistence data-loss CRITICALs ([baee9c2](https://github.com/jessemaxh/GlanceTerm/commit/baee9c2092d0eb37236cb4e2eaca8a4804add0ed))
* **ai-sidebar:** worktree removeSet non-force teardown is atomic (review MEDIUM) ([0dd7c09](https://github.com/jessemaxh/GlanceTerm/commit/0dd7c094d0c826e8491db9aef012b7ca866d2974))


### Miscellaneous Chores

* next release is v0.2.0 (worktree isolation) ([ce9d7d9](https://github.com/jessemaxh/GlanceTerm/commit/ce9d7d964ce5ad44b8750ac6b716e76df2669117))

## [0.1.2](https://github.com/jessemaxh/GlanceTerm/compare/v0.1.1...v0.1.2) (2026-06-23)


### Bug Fixes

* **ai-sidebar:** subagent tool events must not clobber the main agent status ([c72c30a](https://github.com/jessemaxh/GlanceTerm/commit/c72c30a8066a392fd1f3409459041bbb5dd6c2f0))

## [0.1.1](https://github.com/jessemaxh/GlanceTerm/compare/v0.1.0...v0.1.1) (2026-06-22)


### Bug Fixes

* **ai-sidebar:** reconcile subagent count against the transcript on idle ([ed917ed](https://github.com/jessemaxh/GlanceTerm/commit/ed917ed1b1d17860423defb1b8446169a2217fbf))
