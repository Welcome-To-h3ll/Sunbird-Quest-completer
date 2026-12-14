// @name Discord Quests Completer
// @description Automatically enrolls in and completes active Discord Quests when you press the header button.
// @version 1.0.0
// @author Artificial Intelligence
// @permissions discord

(function () {
	const CONSTANTS = {
		SUPPORTED_TASKS: [
			'WATCH_VIDEO',
			'PLAY_ON_DESKTOP',
			'STREAM_ON_DESKTOP',
			'PLAY_ACTIVITY',
			'WATCH_VIDEO_ON_MOBILE',
		],
		EXCLUDED_QUEST_ID: '1412491570820812933',
		VIDEO_SPEED: 7,
		HEARTBEAT_INTERVAL_BASE: 30000,
		HEARTBEAT_INTERVAL_VAR: 15000,
		MAX_RETRIES: 3,
		PLAY_ACTIVITY_BASE: 20000,
		PLAY_ACTIVITY_VAR: 10000,
		RATE_LIMIT_BASE_ADD: 1000,
		DEFAULT_ICON: 'res://ic_mana_puzzle_piece_plus',
		RUNNING_TINT: 0xff57f287,
	};

	let isRunning = false;
	let cancelRequested = false;
	let unloaded = false;

	const shouldStop = () => unloaded || cancelRequested;

	async function sleepInterruptible(ms) {
		const step = 1000;
		let remaining = ms;
		while (remaining > 0 && !shouldStop()) {
			const chunk = Math.min(remaining, step);
			await phoenix.sleep(chunk);
			remaining -= chunk;
		}
	}

	function parseJsonSafe(res) {
		try {
			return res.json();
		} catch (_) {
			return null;
		}
	}

	function getUserStatus(quest) {
		return quest?.user_status ?? quest?.userStatus ?? null;
	}

	function getConfig(quest) {
		return quest?.config ?? null;
	}

	function getQuestName(quest) {
		const msgs = getConfig(quest)?.messages;
		return msgs?.quest_name ?? msgs?.questName ?? 'Unknown Quest';
	}

	function getTaskConfig(quest) {
		const cfg = getConfig(quest);
		return cfg?.task_config ?? cfg?.taskConfig ?? cfg?.task_config_v2 ?? cfg?.taskConfigV2 ?? null;
	}

	function getExpiresAt(quest) {
		const cfg = getConfig(quest);
		return cfg?.expires_at ?? cfg?.expiresAt ?? null;
	}

	function getCompletedAt(quest) {
		const status = getUserStatus(quest);
		return status?.completed_at ?? status?.completedAt ?? null;
	}

	function getEnrolledAt(quest) {
		const status = getUserStatus(quest);
		return status?.enrolled_at ?? status?.enrolledAt ?? null;
	}

	function getConfigVersion(quest) {
		const cfg = getConfig(quest);
		return cfg?.config_version ?? cfg?.configVersion ?? 2;
	}

	function extractHeartbeatProgress(quest, body, progressKey, fallback) {
		if (!body) return fallback;
		if (getConfigVersion(quest) === 1) {
			const val = body?.user_status?.stream_progress_seconds ?? body?.userStatus?.streamProgressSeconds;
			return typeof val === 'number' ? val : fallback;
		}
		const val =
			body?.progress?.[progressKey]?.value ??
			body?.user_status?.progress?.[progressKey]?.value ??
			body?.userStatus?.progress?.[progressKey]?.value;
		return typeof val === 'number' ? val : fallback;
	}

	async function fetchQuests() {
		const res = await phoenix.discord.get('/quests/@me');
		if (!res.ok) {
			throw new Error(`Failed to fetch quests (HTTP ${res.status})`);
		}
		const data = parseJsonSafe(res);
		const list = Array.isArray(data) ? data : data?.quests;
		return Array.isArray(list) ? list : [];
	}

	async function enrollQuest(quest) {
		if (getEnrolledAt(quest)) return;
		const name = getQuestName(quest);
		try {
			const res = await phoenix.discord.post(`/quests/${quest.id}/enroll`, { location: 0 });
			if (res.ok) {
				const body = parseJsonSafe(res);
				if (body) {
					quest.user_status = body;
					quest.userStatus = body;
				}
				phoenix.log.info(`Enrolled in: ${name}`);
			} else {
				phoenix.log.warn(`Failed to enroll in ${name}: HTTP ${res.status}`);
			}
		} catch (e) {
			phoenix.log.warn(`Failed to enroll in ${name}:`, e);
		}
	}

	async function pollHeartbeat(quest, secondsNeeded, initialSecondsDone, progressKey) {
		let secondsDone = initialSecondsDone || 0;
		let retryCount = 0;
		const startTime = Date.now();
		const questName = getQuestName(quest);

		while (secondsDone < secondsNeeded && !shouldStop()) {
			try {
				const res = await phoenix.discord.post(`/quests/${quest.id}/heartbeat`, {});
				const body = parseJsonSafe(res);

				if (res.status === 429) {
					const retryAfter = (body?.retry_after || 1) * 1000;
					phoenix.log.warn(`[${questName}] Rate limited, waiting ${retryAfter}ms`);
					await sleepInterruptible(retryAfter + Math.random() * CONSTANTS.RATE_LIMIT_BASE_ADD);
					continue;
				}

				if (!res.ok) {
					retryCount++;
					if (retryCount > CONSTANTS.MAX_RETRIES) {
						phoenix.log.warn(`[${questName}] Heartbeat failed after ${retryCount} retries (HTTP ${res.status}). Halting.`);
						return;
					}
					phoenix.log.warn(`[${questName}] Heartbeat HTTP ${res.status} (retry ${retryCount}/${CONSTANTS.MAX_RETRIES})`);
				} else {
					const progress = extractHeartbeatProgress(quest, body, progressKey, secondsDone);
					secondsDone = Math.max(secondsDone, progress);
					const elapsedSeconds = Math.round((Date.now() - startTime) / 1000);
					phoenix.log.info(`[${questName}] Progress: ${secondsDone}/${secondsNeeded} (elapsed: ${elapsedSeconds}s)`);
					retryCount = 0;
				}
			} catch (e) {
				retryCount++;
				if (retryCount > CONSTANTS.MAX_RETRIES) {
					phoenix.log.warn(`[${questName}] Heartbeat error after ${retryCount} retries. Halting.`, e);
					return;
				}
				phoenix.log.warn(`[${questName}] Heartbeat error (retry ${retryCount}/${CONSTANTS.MAX_RETRIES}):`, e);
			}

			if (secondsDone >= secondsNeeded || shouldStop()) break;

			const jitter = Math.floor(Math.random() * CONSTANTS.HEARTBEAT_INTERVAL_VAR);
			await sleepInterruptible(CONSTANTS.HEARTBEAT_INTERVAL_BASE + jitter);
		}
	}

	async function getVocalChannelId() {
		try {
			const dmRes = await phoenix.discord.get('/users/@me/channels');
			if (dmRes.ok) {
				const dms = parseJsonSafe(dmRes);
				if (Array.isArray(dms) && dms.length > 0 && dms[0]?.id) {
					return dms[0].id;
				}
			}

			const guildsRes = await phoenix.discord.get('/users/@me/guilds');
			if (guildsRes.ok) {
				const guilds = parseJsonSafe(guildsRes);
				if (Array.isArray(guilds)) {
					for (const guild of guilds) {
						if (!guild?.id || shouldStop()) continue;
						const chRes = await phoenix.discord.get(`/guilds/${guild.id}/channels`);
						if (!chRes.ok) continue;
						const channels = parseJsonSafe(chRes);
						if (!Array.isArray(channels)) continue;
						const voice = channels.find((c) => c?.type === 2 && c?.id);
						if (voice) return voice.id;
					}
				}
			}
		} catch (e) {
			phoenix.log.warn('Error looking up voice/DM channel:', e);
		}
		return null;
	}

	async function runVideoQuest(quest, secondsNeeded, initialSecondsDone) {
		const questName = getQuestName(quest);
		const speed = CONSTANTS.VIDEO_SPEED;
		let secondsDone = initialSecondsDone;
		let completed = false;
		let retryCount = 0;

		while (secondsDone < secondsNeeded && !shouldStop()) {
			const remaining = Math.min(speed, secondsNeeded - secondsDone);
			await sleepInterruptible(remaining * 1000);
			if (shouldStop()) return;

			const timestamp = secondsDone + speed;
			try {
				const res = await phoenix.discord.post(`/quests/${quest.id}/video-progress`, {
					timestamp: Math.min(secondsNeeded, timestamp + Math.random()),
				});
				const body = parseJsonSafe(res);

				if (res.status === 429) {
					const retryAfter = (body?.retry_after || 1) * 1000;
					phoenix.log.warn(`[${questName}] Rate limited, waiting ${retryAfter}ms`);
					await sleepInterruptible(retryAfter + Math.random() * CONSTANTS.RATE_LIMIT_BASE_ADD);
					continue;
				}

				if (!res.ok) {
					retryCount++;
					phoenix.log.warn(`[${questName}] video-progress HTTP ${res.status}`);
					if (retryCount > CONSTANTS.MAX_RETRIES) return;
				} else {
					retryCount = 0;
					completed = (body?.completed_at ?? body?.completedAt) != null;
					secondsDone = Math.min(secondsNeeded, timestamp);
					const pct = secondsNeeded > 0 ? Math.round((secondsDone / secondsNeeded) * 100) : 100;
					phoenix.log.info(`[${questName}] video-progress -> ${secondsDone}/${secondsNeeded} (${pct}%)`);
				}
			} catch (e) {
				retryCount++;
				phoenix.log.warn(`[${questName}] video-progress error:`, e);
				if (retryCount > CONSTANTS.MAX_RETRIES) return;
			}

			if (completed || secondsDone >= secondsNeeded) break;
		}

		if (!completed && !shouldStop()) {
			try {
				await phoenix.discord.post(`/quests/${quest.id}/video-progress`, {
					timestamp: secondsNeeded,
				});
			} catch (e) {
				phoenix.log.warn(`[${questName}] final video-progress error:`, e);
			}
		}
	}

	async function runActivityQuest(quest, secondsNeeded, initialSecondsDone) {
		const questName = getQuestName(quest);
		const channelId = await getVocalChannelId();
		if (!channelId) {
			phoenix.log.warn(`[${questName}] Could not find suitable channel for PLAY_ACTIVITY.`);
			return;
		}

		const streamKey = `call:${channelId}:1`;
		const startTime = Date.now();
		let secondsDone = initialSecondsDone;
		let retryCount = 0;

		while (!shouldStop()) {
			try {
				const res = await phoenix.discord.post(`/quests/${quest.id}/heartbeat`, {
					stream_key: streamKey,
					terminal: false,
				});
				const body = parseJsonSafe(res);

				if (res.status === 429) {
					const retryAfter = (body?.retry_after || 1) * 1000;
					phoenix.log.warn(`[${questName}] Rate limited, waiting ${retryAfter}ms`);
					await sleepInterruptible(retryAfter + Math.random() * CONSTANTS.RATE_LIMIT_BASE_ADD);
					continue;
				}

				if (!res.ok) {
					retryCount++;
					if (retryCount > CONSTANTS.MAX_RETRIES) return;
				} else {
					const progress = body?.progress?.PLAY_ACTIVITY?.value ?? secondsDone;
					secondsDone = Math.max(secondsDone, progress);
					const elapsedSeconds = Math.round((Date.now() - startTime) / 1000);
					phoenix.log.info(`[${questName}] Progress: ${secondsDone}/${secondsNeeded} (elapsed: ${elapsedSeconds}s)`);
					retryCount = 0;

					if (secondsDone >= secondsNeeded) {
						try {
							await phoenix.discord.post(`/quests/${quest.id}/heartbeat`, {
								stream_key: streamKey,
								terminal: true,
							});
						} catch (err) {
							phoenix.log.warn(`[${questName}] Error on terminal heartbeat:`, err);
						}
						break;
					}
				}
			} catch (e) {
				retryCount++;
				if (retryCount > CONSTANTS.MAX_RETRIES) return;
			}

			const jitter = Math.random() * CONSTANTS.PLAY_ACTIVITY_VAR;
			await sleepInterruptible(CONSTANTS.PLAY_ACTIVITY_BASE + jitter);
		}
	}

	async function runQuest(quest) {
		const questName = getQuestName(quest);
		const taskConfig = getTaskConfig(quest);

		if (!taskConfig || !taskConfig.tasks) {
			phoenix.log.info(`Quest ${questName}: missing task configuration — not supported.`);
			return;
		}

		const taskName = CONSTANTS.SUPPORTED_TASKS.find((x) => taskConfig.tasks[x] != null);
		if (!taskName) {
			phoenix.log.info(
				`Quest ${questName}: task type not supported — available: ${Object.keys(taskConfig.tasks).join(', ')}`,
			);
			return;
		}

		const taskData = taskConfig.tasks[taskName];
		const secondsNeeded = taskData?.target || 0;
		const secondsDone = getUserStatus(quest)?.progress?.[taskName]?.value ?? 0;

		phoenix.log.info(`--- Starting Quest: ${questName} (${taskName}) ---`);

		if (taskName === 'WATCH_VIDEO' || taskName === 'WATCH_VIDEO_ON_MOBILE') {
			await runVideoQuest(quest, secondsNeeded, secondsDone);
		} else if (taskName === 'PLAY_ON_DESKTOP' || taskName === 'STREAM_ON_DESKTOP') {
			await pollHeartbeat(quest, secondsNeeded, secondsDone, taskName);
		} else if (taskName === 'PLAY_ACTIVITY') {
			await runActivityQuest(quest, secondsNeeded, secondsDone);
		}
	}

	function updateButtons(patch) {
		for (const btn of buttons) {
			btn?.update?.(patch);
		}
	}

	async function runDiscordQuests() {
		if (isRunning) return;
		isRunning = true;
		cancelRequested = false;

		updateButtons({
			label: 'Running Quests...',
			tint: CONSTANTS.RUNNING_TINT,
		});

		try {
			const allQuests = await fetchQuests();
			const now = Date.now();
			const quests = allQuests.filter((x) => {
				if (!x || x.id === CONSTANTS.EXCLUDED_QUEST_ID) return false;
				if (getCompletedAt(x)) return false;
				const expiresAt = getExpiresAt(x);
				if (!expiresAt || new Date(expiresAt).getTime() <= now) return false;
				const tasks = getTaskConfig(x)?.tasks;
				if (!tasks) return false;
				return CONSTANTS.SUPPORTED_TASKS.some((y) => Object.keys(tasks).includes(y));
			});

			if (quests.length === 0) {
				phoenix.log.info("You don't have any uncompleted quests!");
				phoenix.ui.toast('No uncompleted quests found.');
				return;
			}

			phoenix.log.info(`Found ${quests.length} quest(s) to enroll and complete.`);
			phoenix.ui.notify({
				title: 'Discord Quests',
				body: `Starting ${quests.length} quest(s)...`,
				icon: CONSTANTS.DEFAULT_ICON,
			});

			await Promise.allSettled(quests.map((q) => enrollQuest(q)));

			if (shouldStop()) return;

			const results = await Promise.allSettled(quests.map((q) => runQuest(q)));

			let succeeded = 0;
			let failed = 0;
			results.forEach((r, i) => {
				const qName = getQuestName(quests[i]);
				if (r.status === 'fulfilled') {
					succeeded++;
					phoenix.log.info(`- ${qName}: done`);
				} else {
					failed++;
					phoenix.log.warn(`- ${qName}: failed ->`, r.reason);
				}
			});

			if (!unloaded) {
				const summary = cancelRequested
					? 'Quest runner stopped.'
					: `Processed ${succeeded} quest(s)${failed > 0 ? ` (${failed} failed)` : ''}.`;
				phoenix.ui.notify({
					title: 'Discord Quests',
					body: summary,
					icon: CONSTANTS.DEFAULT_ICON,
				});
			}
		} catch (err) {
			phoenix.log.error('Critical error during quest execution:', err);
			if (!unloaded) {
				phoenix.ui.notify({
					title: 'Discord Quests Error',
					body: err?.message || String(err),
					icon: CONSTANTS.DEFAULT_ICON,
					accent: 0xffed4245,
				});
			}
		} finally {
			isRunning = false;
			cancelRequested = false;
			if (!unloaded) {
				updateButtons({
					label: 'Run Quests',
					tint: null,
				});
			}
		}
	}

	async function handleButtonPress() {
		if (isRunning) {
			const choice = await phoenix.ui.choose({
				title: 'Discord Quests',
				message: 'Quests are currently running. Stop them?',
				options: [
					{ label: 'Stop Quests', danger: true },
					{ label: 'Keep Running' },
				],
			});
			if (choice === 0) {
				cancelRequested = true;
				phoenix.ui.toast('Stopping quests...');
			}
			return;
		}

		await runDiscordQuests();
	}

	const buttons = [
		phoenix.ui.addHeaderButton({
			icon: CONSTANTS.DEFAULT_ICON,
			label: 'Run Quests',
			onPress: handleButtonPress,
		}),
	];

	if (typeof phoenix.ui.addServerListButton === 'function') {
		buttons.push(
			phoenix.ui.addServerListButton({
				label: 'Quests',
				onPress: handleButtonPress,
			}),
		);
	}

	phoenix.settings.define({
		runQuests: {
			type: 'button',
			title: 'Run Discord Quests',
			description: 'Enroll in and complete all active supported quests.',
			onPress: handleButtonPress,
		},
	});

	phoenix.onUnload(() => {
		unloaded = true;
		cancelRequested = true;
		for (const removeBtn of buttons) {
			removeBtn?.();
		}
	});
})();
