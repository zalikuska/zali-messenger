// --- ZaliInterface: Журнал диагностики и голосовая телеметрия. ---
// Часть класса ZaliInterface (см. web/src/interface.js). Тела методов
// перенесены сюда дословно; ZaliMixin копирует дескрипторы на прототип,
// поэтому поведение и неперечисляемость методов те же, что у class-тела.
const ZALI_LOG_BODY_LIMIT = 300;

ZaliMixin(ZaliInterface, class {

    addLogEntry({ type, msg, ts }) {
        // Mirror to console so the native console-hook persists the full in-app
        // journal to zali-debug.log on disk (readable without the UI).
        // Ошибки журнала — console.warn: шелл кладёт их ещё и в файл ошибок.
        try {
            const kind = String(type || '').toUpperCase();
            const out = kind === 'ERROR' ? console.error : kind === 'WARN' ? console.warn : console.log;
            out(`[ZALI][journal] ${type}: ${msg}`);
            this.mirrorLogToNative?.(kind === 'ERROR' ? 'ERROR' : kind === 'WARN' ? 'WARN' : 'INFO', `[ZALI][journal] ${type}: ${msg}`);
        } catch (e) {}
        // Копия для диагностического отчёта (diagnostic_reports.js): журнал в DOM
        // читать оттуда не годится — его очищают кнопкой и обрезают.
        this.pushDiagRing('_journalRing', `${ts} ${type}: ${msg}`);
        // В DOM журнал уходит пачкой раз в кадр. Прямая вставка читала
        // body.scrollHeight сразу после того, как вызывающий (receiveMessage,
        // отправка, звонок) только что поменял сайдбар или список, — это
        // принудительная синхронная раскладка всего документа на каждую строку
        // журнала: 9 из 13 мс приёма одного сообщения на аккаунте со 150 чатами.
        const pending = this._pendingLogEntries || (this._pendingLogEntries = []);
        pending.push({ type, msg, ts });
        if (pending.length > ZALI_LOG_BODY_LIMIT) pending.splice(0, pending.length - ZALI_LOG_BODY_LIMIT);
        if (this._logFlushScheduled) return;
        this._logFlushScheduled = true;
        const flush = () => this.flushLogEntries();
        if (typeof requestAnimationFrame === 'function') requestAnimationFrame(flush);
        else setTimeout(flush, 16);
    }

    // Выгружает накопленные строки журнала в #logBody одной вставкой. Зовётся из
    // кадра, а также синхронно теми, кто читает журнал из DOM (отчёт о сбое
    // расшифровки), чтобы они видели и ещё не отрисованные строки.
    flushLogEntries() {
        this._logFlushScheduled = false;
        const pending = this._pendingLogEntries;
        if (!pending || !pending.length) return;
        this._pendingLogEntries = [];
        const body = document.getElementById('logBody');
        if (!body) return;
        let html = '';
        for (const { type, msg, ts } of pending) {
            html += `<div class="log-entry log-${this.esc(type)}"><span class="ts">[${this.esc(ts)}]</span>${this.esc(type)}: ${this.esc(msg)}</div>`;
        }
        body.insertAdjacentHTML('beforeend', html);
        while (body.childElementCount > ZALI_LOG_BODY_LIMIT) body.removeChild(body.firstElementChild);
        body.scrollTop = body.scrollHeight;
    }

    // Always-on counterpart of voiceTrace, for the handful of facts that decide
    // whether a call carries audio: ICE/connection state, which candidate pair won
    // (host/srflx/relay), and why a link died. voiceTrace is gated behind a dev
    // toggle nobody has enabled *before* a call goes wrong, which is exactly when
    // the data is needed — every failed call so far had to be diagnosed from the
    // server's signalling log alone, which cannot see ICE at all. A handful of lines
    // per call; on macOS they land in zali-debug.log via the console mirror.
    // `everyMs` — периодическая строка (статистика микрофона/видео раз в 10 с): в кольцо
    // отчёта идёт каждая, в журнал и файл шелла — не чаще раза в everyMs на stage+stream
    // и уровень. Окно у каждого уровня своё: первая WARN после INFO пишется сразу, повтор
    // той же WARN — раз в минуту; ERROR — всегда. Раньше час звонка давал ~1500 таких
    // строк в zali-debug.log.
    voiceDiag(stage, details = {}, level = 'INFO', { everyMs = 0 } = {}) {
        const ts = new Date().toLocaleTimeString();
        const compact = this.formatVoiceDetails(details);
        const message = compact ? `${stage} ${compact}` : stage;
        // Kept whatever the dev trace toggle says, and kept ACROSS calls: the
        // question asked after a bad call is always "what happened", and by then
        // voice.traceLines has been wiped by resetVoiceState and the 14-line window
        // was long gone anyway. This ring is the record that survives to be read.
        this.pushVoiceDiagLine({ ts, level, stage, message });
        if (everyMs > 0 && level !== 'ERROR' && this.logEvery?.(`voice:${stage}:${details?.stream ?? details?.peer ?? ''}:${level}`, everyMs) === null) return;
        if (this.voiceTraceEnabled) {
            // Trace prints the same line with the full detail objects; printing it
            // twice would only double the journal.
            this.voiceTrace(stage, details, level);
            return;
        }
        // addLogEntry сам зеркалит строку в консоль (а оттуда — в файл шелла); отдельный
        // console.log('[VOICE]') писал каждую строку звонка в zali-debug.log дважды.
        this.addLogEntry({ type: level, msg: `[VOICE] ${message}`, ts });
    }

    // One formatter for both voiceDiag and voiceTrace, so a line reads the same
    // whichever of the two produced it — a log where the same fact is spelled two
    // ways cannot be grepped, and grepping it is the entire point.
    formatVoiceDetails(details = {}) {
        return Object.entries(details)
            .filter(([, value]) => value !== undefined && value !== null && value !== '')
            .map(([key, value]) => {
                if (Array.isArray(value)) {
                    const hasObjects = value.some(item => item !== null && typeof item === 'object');
                    if (hasObjects) {
                        try { return `${key}=${JSON.stringify(value)}`; } catch (e) { return `${key}=[object]`; }
                    }
                    return `${key}=[${value.join(',')}]`;
                }
                if (typeof value === 'object') {
                    try { return `${key}=${JSON.stringify(value)}`; } catch (e) { return `${key}=[object]`; }
                }
                return `${key}=${String(value)}`;
            })
            .join(' ');
    }

    // Bounded and deliberately NOT part of this.voice: resetVoiceState clears voice
    // state at the exact moment the interesting call ends, so anything kept there is
    // erased before anyone can look at it. 400 lines is a couple of full calls with
    // per-peer health sampling, and each line is a short string — no payloads, no
    // MediaStream references, nothing that can pin memory (see the perf invariants
    // in CLAUDE.md).
    pushVoiceDiagLine(line) {
        const ring = this._voiceDiagRing || (this._voiceDiagRing = []);
        ring.push(line);
        if (ring.length > 400) ring.splice(0, ring.length - 400);
    }

    // A rebuilt peer connection loses every counter it was carrying, so the tally
    // lives on the call instead of the entry. Rebuilds are the loudest signal that a
    // link was fighting the session state rather than the network: one is routine
    // recovery, five in a call means something upstream keeps producing offers this
    // side cannot take.
    countVoicePeerRebuild(peer, reason = '') {
        this.voice.rebuilds = Number(this.voice.rebuilds || 0) + 1;
        this.voiceDiag('peer-rebuild', {
            peer,
            reason,
            roomId: this.voice.roomId || '',
            total: this.voice.rebuilds,
            ...this.voicePeerSnapshot(peer),
        }, 'WARN');
    }

    // The whole ring as text, newest last — what to paste into a bug report. Also
    // what the "скопировать диагностику" control in the voice panel hands over.
    dumpVoiceDiagnostics() {
        const ring = Array.isArray(this._voiceDiagRing) ? this._voiceDiagRing : [];
        return ring.map(line => `[${line.ts}] ${line.level} ${line.message}`).join('\n');
    }

    // Compact, always-cheap description of one peer link. Every diagnostic that
    // names a peer includes it, so a single line answers "in what state did this
    // happen" without cross-referencing three others.
    voicePeerSnapshot(peer) {
        const entry = this.voice.peerConnections.get(String(peer || '').trim());
        if (!entry?.pc) return {};
        return {
            pcState: entry.pc.connectionState || '',
            ice: entry.pc.iceConnectionState || '',
            gathering: entry.pc.iceGatheringState || '',
            signaling: entry.pc.signalingState || '',
            offerSent: !!entry.offerSent,
            negotiating: !!entry.negotiating,
            renegPending: !!entry.renegotiationPending,
            needsIceRestart: !!entry.needsIceRestart,
            answerWatchdog: !!entry.answerWatchdog,
            answerRetries: Number(entry.answerRetries || 0),
            linkRecovery: Number(entry.linkRecoveryAttempts || 0),
            candOut: Number(entry.generatedIceCandidates || 0),
            candIn: Number(entry.receivedIceCandidates || 0),
            candTypes: entry.gatheredCandidateTypes ? Array.from(entry.gatheredCandidateTypes).join('/') : '',
            pendingIce: entry.pendingIceCandidates?.length || 0,
        };
    }

    // Answers "connected but silent" without guesswork, on a real call: does RTP
    // actually arrive, and is the sink able to play it? Every silent call so far had
    // to be argued about from first principles because nothing recorded these two
    // facts together. One line per peer every 10 s, always on.
    async reportVoiceAudioHealth(peer) {
        const entry = this.voice.peerConnections.get(peer);
        if (!entry?.pc?.getStats) return;
        try {
            const stats = await entry.pc.getStats();
            let inPackets = 0;
            let inBytes = 0;
            let inLost = 0;
            let inJitter = null;
            let level = null;
            let concealed = null;
            // Чем кончились потери: дыры, восстановлено из дубля (RED/FEC), растянуто и сжато
            // буфером приёма. По ним видно, проглочен звук в сети или ещё до неё.
            const repair = {};
            // Cumulative seconds the jitter buffer held samples, and how many samples
            // it let out. Their per-interval ratio is how long received voice waits
            // before it is played — the receive half of call delay, and the half the
            // network's RTT figure below says nothing about.
            let jbDelay = null;
            let jbEmitted = null;
            let outPackets = 0;
            let outBytes = 0;
            let outLevel = null;
            // remote-inbound-rtp is what the PEER reports about OUR stream. It is the
            // only view of the upstream direction we have: local outbound counters
            // rise happily while every packet is dropped in the network, so "we are
            // sending" and "they are receiving" are different questions and only this
            // report answers the second one.
            let remoteLost = null;
            let remoteJitter = null;
            let rtt = null;
            let availableOut = null;
            stats.forEach(report => {
                const isAudio = report.kind === 'audio' || report.mediaType === 'audio';
                if (report.type === 'inbound-rtp' && isAudio) {
                    inPackets = report.packetsReceived ?? inPackets;
                    inBytes = report.bytesReceived ?? inBytes;
                    inLost = report.packetsLost ?? inLost;
                    if (typeof report.jitter === 'number') inJitter = report.jitter;
                    if (typeof report.audioLevel === 'number') level = report.audioLevel;
                    if (typeof report.concealedSamples === 'number') concealed = report.concealedSamples;
                    for (const [name, key] of [['holes', 'concealmentEvents'], ['repaired', 'fecPacketsReceived'], ['stretched', 'insertedSamplesForDeceleration'], ['squeezed', 'removedSamplesForAcceleration']]) {
                        if (typeof report[key] === 'number') repair[name] = (repair[name] || 0) + report[key];
                    }
                    if (typeof report.jitterBufferDelay === 'number') jbDelay = report.jitterBufferDelay;
                    if (typeof report.jitterBufferEmittedCount === 'number') jbEmitted = report.jitterBufferEmittedCount;
                }
                if (report.type === 'outbound-rtp' && isAudio) {
                    outPackets = report.packetsSent ?? outPackets;
                    outBytes = report.bytesSent ?? outBytes;
                }
                if (report.type === 'media-source' && isAudio && typeof report.audioLevel === 'number') {
                    outLevel = report.audioLevel;
                }
                if (report.type === 'remote-inbound-rtp' && isAudio) {
                    if (typeof report.packetsLost === 'number') remoteLost = report.packetsLost;
                    if (typeof report.jitter === 'number') remoteJitter = report.jitter;
                    if (typeof report.roundTripTime === 'number') rtt = report.roundTripTime;
                }
                if (report.type === 'candidate-pair' && (report.selected || (report.state === 'succeeded' && report.nominated))) {
                    if (typeof report.currentRoundTripTime === 'number') rtt = report.currentRoundTripTime;
                    if (typeof report.availableOutgoingBitrate === 'number') availableOut = report.availableOutgoingBitrate;
                }
            });
            const audio = this.voice.remoteAudios.get(peer);
            const prevIn = entry.lastInboundBytes || 0;
            const prevOut = entry.lastOutboundBytes || 0;
            entry.lastInboundBytes = inBytes;
            entry.lastOutboundBytes = outBytes;
            let jbMs = null;
            if (jbDelay !== null && jbEmitted !== null) {
                const emitted = jbEmitted - (entry.lastJbEmitted || 0);
                if (emitted > 0) jbMs = ((jbDelay - (entry.lastJbDelay || 0)) / emitted) * 1000;
                entry.lastJbDelay = jbDelay;
                entry.lastJbEmitted = jbEmitted;
            }
            const arriving = inBytes > prevIn;
            // Усиленный путь (prefs.js, applyRemoteBoost) играет голос через WebAudio, а <audio>
            // при этом молчит (volume 0). Если собеседник говорит (decoded audioLevel из RTP), а
            // MediaStreamSource того же потока отдаёт тишину два замера подряд (20 с), граф мёртв —
            // для слушающего это «слышно всех, кроме одного», хотя у остальных всё в порядке.
            // Возвращаем этого человека на <audio>; граф для него больше не берётся, пока не
            // пересоздан источник (новый поток, новый meter).
            const gMeter = this.voice.meterRemote?.get(peer);
            if (gMeter && this.voice.remoteBoost?.has(peer) && !gMeter.graphDead) {
                const fresh = typeof gMeter.lastDbAt === 'number' && performance.now() - gMeter.lastDbAt < 3000;
                const speaking = arriving && typeof level === 'number' && level > 0.02;
                if (speaking && fresh && gMeter.lastDb < -85) {
                    entry.graphSilentTicks = (entry.graphSilentTicks || 0) + 1;
                    if (entry.graphSilentTicks >= 2) {
                        gMeter.graphDead = true;
                        entry.graphSilentTicks = 0;
                        this.voiceTrace?.('remote-boost-dead', { peer, rxLevel: Math.round(level * 1000) / 1000, analyserDb: Math.round(gMeter.lastDb) }, 'WARN');
                        this.applyRemoteBoost?.(peer);
                    }
                } else {
                    entry.graphSilentTicks = 0;
                }
            }
            // A dead upstream is as silent as a dead downstream and used to be
            // invisible here: the old line reported only what we RECEIVE, so "он меня
            // не слышит" had no evidence at all. A muted mic legitimately stops the
            // byte counter, so mute is reported next to it rather than mixed into the
            // verdict.
            const sending = outBytes > prevOut;
            const localTrack = this.voice.localStream?.getAudioTracks?.()[0] || null;
            // This used to only *report* a paused or muted sink. Reporting it is the
            // hard part, but doing nothing about it means the one condition we can
            // actually fix is the one we watch go by every 10 s — retry the playback
            // as well. It costs a play() call and is a no-op when the sink is healthy.
            if (audio && (audio.paused || (audio.muted && !this.voice.deafened))) {
                this.syncRemoteAudioPlaybackMode();
            }
            const snapshot = this.voicePeerSnapshot(peer);
            // "No RTP" is only a fault once the link claims to be up. Before that it
            // is just a call in the middle of connecting, and a WARN on every single
            // call — several per peer in a group — is how a diagnostic line stops
            // being read at all. The failure of a link that never connects is
            // reported by pc-state and link-recovery, which are about that.
            const live = snapshot.pcState === 'connected' || snapshot.pcState === 'completed';
            const healthy = arriving
                && (sending || this.voice.muted)
                && !!audio && !audio.paused && (!audio.muted || this.voice.deafened);
            this.noteVoiceCallQuality(entry, {
                live, arriving, sending, inPackets, inLost, inJitter, jbMs, concealed,
                remoteLost, remoteJitter, rtt, level, outLevel,
            });
            this.voiceDiag('audio-health', {
                peer,
                roomId: this.voice.roomId || '',
                rx: arriving ? 'flowing' : 'STALLED',
                tx: sending ? 'flowing' : (this.voice.muted ? 'muted' : 'STALLED'),
                pcState: snapshot.pcState || '',
                ice: snapshot.ice || '',
                signaling: snapshot.signaling || '',
                inPackets,
                inBytes,
                inLost,
                inJitter: inJitter === null ? '' : inJitter.toFixed(4),
                jbMs: jbMs === null ? '' : Math.round(jbMs),
                concealed: concealed === null ? '' : concealed,
                ...repair,
                outPackets,
                outBytes,
                peerLost: remoteLost === null ? '' : remoteLost,
                peerJitter: remoteJitter === null ? '' : remoteJitter.toFixed(4),
                rtt: rtt === null ? '' : rtt.toFixed(3),
                availOutKbps: availableOut === null ? '' : Math.round(availableOut / 1000),
                rxLevel: level === null ? '' : level.toFixed(3),
                txLevel: outLevel === null ? '' : outLevel.toFixed(3),
                sink: audio ? (audio.muted ? 'MUTED' : audio.paused ? 'PAUSED' : 'playing') : 'NO ELEMENT',
                volume: audio ? audio.volume : '',
                ctx: this.voice.audioContext?.state || 'none',
                ctxHz: this.voice.audioContext?.sampleRate || '',
                mic: localTrack ? `${localTrack.readyState}:${localTrack.enabled ? 'on' : 'off'}` : 'none',
                muted: !!this.voice.muted,
                deafened: !!this.voice.deafened,
                candTypes: snapshot.candTypes || '',
            }, (healthy || !live) ? 'INFO' : 'WARN', { everyMs: 60000 });
            this.reportVoiceVideoHealth(peer, entry, stats, { rtt, availableOut });
            this.noteMediaCodecs(`p2p:${peer}`, stats);
        } catch (error) {
            this.voiceDiag('audio-health-failed', { peer, error: error?.message || String(error) }, 'WARN');
        }
    }

    /**
     * Переключения кодеков — строкой на КАЖДОЕ изменение, без опроса раз в N секунд.
     * По каждому идущему потоку (направление × вид × rid/ssrc) запоминаем «паспорт»:
     * кодек с параметрами (fmtp: profile-level-id, packetization-mode, useinbandfec),
     * реализацию кодировщика/декодера (libvpx, VideoToolbox, ExternalEncoder…) и признак
     * аппаратного (powerEfficient). Изменился — `codec change …` с было/стало. Отдельно
     * — причина ограничения качества кодировщика: ушла в cpu/bandwidth — WARN, вернулась
     * в none — INFO. Вызывается из уже идущих getStats (audio-health, SFU) — свой
     * опрос не нужен.
     */
    noteMediaCodecs(scope, stats) {
        if (!stats?.forEach) return;
        const seen = this._mediaCodecSeen || (this._mediaCodecSeen = new Map());
        stats.forEach(r => {
            if (r.type !== 'outbound-rtp' && r.type !== 'inbound-rtp') return;
            const kind = r.kind || r.mediaType || '';
            if (kind !== 'audio' && kind !== 'video') return;
            const dir = r.type === 'outbound-rtp' ? 'out' : 'in';
            const codec = stats.get?.(r.codecId);
            if (!codec) return;
            const name = String(codec.mimeType || '').replace(/^(audio|video)\//i, '');
            const fmtp = String(codec.sdpFmtpLine || '').replace(/\s+/g, '');
            const impl = dir === 'out' ? (r.encoderImplementation || '') : (r.decoderImplementation || '');
            const hw = dir === 'out' ? r.powerEfficientEncoder : r.powerEfficientDecoder;
            const passport = `${name}${fmtp ? `(${fmtp})` : ''}${impl ? ` impl=${impl}` : ''}${hw === undefined ? '' : ` hw=${hw}`}`;
            const key = `${scope}|${dir}|${kind}|${r.rid || r.ssrc || r.mid || ''}`;
            const prev = seen.get(key);
            const limit = dir === 'out' && kind === 'video' ? String(r.qualityLimitationReason || 'none') : '';
            if (!prev || prev.passport !== passport) {
                this.voiceDiag('codec', {
                    scope, dir, kind, rid: r.rid || '',
                    from: prev ? prev.passport : '', to: passport,
                    res: r.frameWidth ? `${r.frameWidth}x${r.frameHeight}` : '',
                }, 'INFO');
            }
            if (limit && prev && prev.limit !== limit) {
                this.voiceDiag('codec-quality-limit', {
                    scope, rid: r.rid || '', from: prev.limit, to: limit,
                    res: r.frameWidth ? `${r.frameWidth}x${r.frameHeight}` : '', fps: Math.round(r.framesPerSecond || 0),
                }, limit === 'none' ? 'INFO' : 'WARN');
            }
            seen.set(key, { passport, limit: limit || prev?.limit || '' });
        });
        if (seen.size > 400) seen.clear();
    }

    // То же для видео (камера, демонстрация экрана) — из того же getStats, без второго
    // вызова. До 2026-11-20 видео в журнале звонка не было вовсе: жалоба «сыпется и
    // зависает» разбиралась только живым CDP на телефоне. По строке на каждую идущую
    // видеодорожку пира за интервал: кодек и кодировщик (программный libvpx или
    // аппаратный), разрешение и fps, фактический и целевой битрейт, чем ограничено
    // качество, повторы/потери/NACK/PLI; на приёме — потери, выброшенные кадры, фризы.
    reportVoiceVideoHealth(peer, entry, stats, { rtt = null, availableOut = null } = {}) {
        const codecs = new Map();
        const rows = [];
        stats.forEach(report => {
            if (report.type === 'codec') codecs.set(report.id, String(report.mimeType || '').replace('video/', ''));
        });
        // Путь медиа: через ретранслятор или напрямую — от него зависят лимиты видео.
        {
            const byId = new Map();
            let pair = null;
            stats.forEach(report => {
                byId.set(report.id, report);
                if (report.type === 'candidate-pair' && (report.selected || (report.state === 'succeeded' && report.nominated))) pair = report;
            });
            if (pair) this.noteVoicePeerPath(peer, entry, byId.get(pair.localCandidateId), byId.get(pair.remoteCandidateId));
        }
        const prev = entry.lastVideoStats || {};
        const next = {};
        const kbps = (key, bytes, ts) => {
            const was = prev[key];
            next[key] = { bytes, ts };
            if (!was || !(ts > was.ts) || bytes < was.bytes) return '';
            return Math.round(((bytes - was.bytes) * 8) / (ts - was.ts));
        };
        const delta = (key, value) => {
            next[key] = value;
            return typeof value === 'number' && typeof prev[key] === 'number' ? value - prev[key] : '';
        };
        stats.forEach(report => {
            const isVideo = report.kind === 'video' || report.mediaType === 'video';
            if (!isVideo) return;
            const mid = String(report.mid ?? report.ssrc ?? '');
            if (report.type === 'outbound-rtp' && report.bytesSent > 0) {
                const id = `out:${mid}`;
                rows.push({
                    dir: 'out',
                    mid,
                    codec: codecs.get(report.codecId) || '',
                    impl: report.encoderImplementation || '',
                    res: report.frameWidth ? `${report.frameWidth}x${report.frameHeight}` : '',
                    fps: typeof report.framesPerSecond === 'number' ? Math.round(report.framesPerSecond) : '',
                    kbps: kbps(id, report.bytesSent, report.timestamp),
                    targetKbps: typeof report.targetBitrate === 'number' ? Math.round(report.targetBitrate / 1000) : '',
                    limit: report.qualityLimitationReason || '',
                    resChanges: report.qualityLimitationResolutionChanges ?? '',
                    retxKB: typeof report.retransmittedBytesSent === 'number' ? Math.round(report.retransmittedBytesSent / 1024) : '',
                    nack: delta(`${id}:nack`, report.nackCount),
                    pli: delta(`${id}:pli`, report.pliCount),
                    keyframes: delta(`${id}:kf`, report.keyFramesEncoded),
                });
            } else if (report.type === 'inbound-rtp' && report.bytesReceived > 0) {
                const id = `in:${mid}`;
                rows.push({
                    dir: 'in',
                    mid,
                    codec: codecs.get(report.codecId) || '',
                    impl: report.decoderImplementation || '',
                    res: report.frameWidth ? `${report.frameWidth}x${report.frameHeight}` : '',
                    fps: typeof report.framesPerSecond === 'number' ? Math.round(report.framesPerSecond) : '',
                    kbps: kbps(id, report.bytesReceived, report.timestamp),
                    lost: delta(`${id}:lost`, report.packetsLost),
                    dropped: delta(`${id}:drop`, report.framesDropped),
                    freezes: delta(`${id}:freeze`, report.freezeCount),
                    freezeMs: (() => {
                        const d = delta(`${id}:freezeDur`, report.totalFreezesDuration);
                        return d === '' ? '' : Math.round(d * 1000);
                    })(),
                    nack: delta(`${id}:nack`, report.nackCount),
                    pli: delta(`${id}:pli`, report.pliCount),
                    jitterMs: typeof report.jitter === 'number' ? Math.round(report.jitter * 1000) : '',
                });
            }
        });
        entry.lastVideoStats = next;
        for (const row of rows) {
            const bad = row.dir === 'out'
                ? (row.limit && row.limit !== 'none')
                : (Number(row.freezes) > 0 || Number(row.dropped) > 5);
            this.voiceDiag('video-health', {
                peer,
                ...row,
                relayed: !!entry.relayed,
                rtt: rtt === null ? '' : rtt.toFixed(3),
                availOutKbps: availableOut === null ? '' : Math.round(availableOut / 1000),
            }, bad ? 'WARN' : 'INFO');
        }
    }

    // Накопитель качества звонка по пиру: audio-health пишется раз в 60 с и в конце звонка
    // от него остаётся одна строка, а «подводный» звук в таких строках не виден. Здесь —
    // худшие значения за весь звонок, из которых в конце собирается вердикт и уходит отчёт.
    noteVoiceCallQuality(entry, s) {
        if (!entry || !s.live) return;
        const q = entry.callQuality || (entry.callQuality = {
            ticks: 0, stalledRx: 0, stalledTx: 0, maxJitterMs: 0, maxJbMs: 0, maxRttMs: 0,
            maxPeerJitterMs: 0, inPackets: 0, inLost: 0, peerLost: 0, concealed: 0,
            rxSilentTicks: 0, txSilentTicks: 0,
        });
        q.ticks += 1;
        if (!s.arriving) q.stalledRx += 1;
        if (!s.sending && !this.voice.muted) q.stalledTx += 1;
        if (typeof s.inJitter === 'number') q.maxJitterMs = Math.max(q.maxJitterMs, s.inJitter * 1000);
        if (typeof s.jbMs === 'number') q.maxJbMs = Math.max(q.maxJbMs, s.jbMs);
        if (typeof s.rtt === 'number') q.maxRttMs = Math.max(q.maxRttMs, s.rtt * 1000);
        if (typeof s.remoteJitter === 'number') q.maxPeerJitterMs = Math.max(q.maxPeerJitterMs, s.remoteJitter * 1000);
        q.inPackets = s.inPackets || q.inPackets;
        q.inLost = Math.max(q.inLost, Number(s.inLost) || 0);
        if (typeof s.remoteLost === 'number') q.peerLost = Math.max(q.peerLost, s.remoteLost);
        if (typeof s.concealed === 'number') q.concealed = s.concealed;
    }

    // Вердикт по накопленному: причины перечислены словами, чтобы в отчёте было видно, что
    // именно сработало. Порог `relayed` — не поломка, а подсказка: путь через ретранслятор.
    voiceCallVerdict(entry) {
        const q = entry?.callQuality;
        if (!q || q.ticks < 1) return { bad: false, reasons: [], q: null };
        const reasons = [];
        const pct = (n, d) => (d > 0 ? (n / d) * 100 : 0);
        const lossIn = pct(q.inLost, q.inLost + q.inPackets);
        const lossOut = pct(q.peerLost, q.peerLost + q.inPackets);
        const concealedPct = pct(q.concealed, q.inPackets * 960);
        if (lossIn > 2) reasons.push(`loss-in ${lossIn.toFixed(1)}%`);
        if (lossOut > 2) reasons.push(`loss-out ${lossOut.toFixed(1)}%`);
        if (q.maxJitterMs > 30) reasons.push(`jitter ${Math.round(q.maxJitterMs)}ms`);
        if (q.maxPeerJitterMs > 30) reasons.push(`peer-jitter ${Math.round(q.maxPeerJitterMs)}ms`);
        if (q.maxRttMs > 300) reasons.push(`rtt ${Math.round(q.maxRttMs)}ms`);
        if (q.maxJbMs > 250) reasons.push(`jitter-buffer ${Math.round(q.maxJbMs)}ms`);
        if (concealedPct > 3) reasons.push(`concealed ${concealedPct.toFixed(1)}%`);
        if (q.stalledRx >= 2) reasons.push(`rx-stalled ${q.stalledRx}`);
        if (q.stalledTx >= 2) reasons.push(`tx-stalled ${q.stalledTx}`);
        return {
            bad: reasons.length > 0,
            reasons,
            q: {
                ticks: q.ticks, lossInPct: +lossIn.toFixed(2), lossOutPct: +lossOut.toFixed(2),
                concealedPct: +concealedPct.toFixed(2), maxJitterMs: Math.round(q.maxJitterMs),
                maxPeerJitterMs: Math.round(q.maxPeerJitterMs), maxJbMs: Math.round(q.maxJbMs),
                maxRttMs: Math.round(q.maxRttMs), stalledRx: q.stalledRx, stalledTx: q.stalledTx,
            },
        };
    }

    // Устройства звука с метками: «Hands-Free» у Bluetooth-гарнитуры в списке вывода — прямое
    // объяснение «как из подводной лодки» в обе стороны. Не дольше 1,5 с: звонок уже закончен.
    async collectVoiceAudioDevices() {
        try {
            const list = await Promise.race([
                navigator.mediaDevices?.enumerateDevices?.() || Promise.resolve([]),
                new Promise(resolve => setTimeout(() => resolve([]), 1500)),
            ]);
            const pick = kind => list.filter(d => d.kind === kind).map(d => String(d.label || '?').slice(0, 80)).slice(0, 8);
            return { inputs: pick('audioinput'), outputs: pick('audiooutput') };
        } catch (_) {
            return { inputs: [], outputs: [] };
        }
    }

    // Отчёт `voice_quality` в конце каждого состоявшегося звонка (≥15 с разговора): плохие
    // цифры — отправляется сразу, чистые — не чаще раза в 10 минут (общий предохранитель).
    // Чистые тоже нужны: жалоба «звук как из подводной лодки» при нормальных потерях и
    // джиттере (2026-12-20, звонок через relay) по цифрам транспорта не видна вовсе, а
    // журнал обработки микрофона и список устройств — видны.
    async sendVoiceQualityReport(summary) {
        const devices = await this.collectVoiceAudioDevices();
        this.voiceDiag('audio-devices', { inputs: devices.inputs.join(' | '), outputs: devices.outputs.join(' | ') });
        const bad = summary.peers.some(p => p.bad);
        await this.sendDiagnosticReport('voice_quality', {
            call: { ...summary, devices },
            bad,
        }, { force: bad });
    }

    // Written once when a call ends, from resetVoiceState, while the peer entries
    // still exist. Answers "how did that call actually go" in one line per peer —
    // without it the only record is a scattering of per-event lines whose totals
    // nobody reconstructs by hand.
    logVoiceCallSummary(reason = 'end') {
        const roomId = String(this.voice.roomId || '').trim();
        if (!roomId && !this.voice.peerConnections.size) return;
        const track = this.voice.callTrack || null;
        const startedAt = Number(track?.startedAt || 0);
        const connectedAt = Number(track?.connectedAt || 0);
        this.voiceDiag('call-summary', {
            reason,
            roomId,
            roomType: this.voice.roomType || '',
            status: this.voice.status || '',
            peers: this.voice.peerConnections.size,
            participants: Array.isArray(this.voice.participants) ? this.voice.participants : [],
            setupMs: startedAt && connectedAt ? connectedAt - startedAt : '',
            talkMs: connectedAt ? Date.now() - connectedAt : '',
            outcome: track?.outcome || '',
            micError: this.voice.micError || '',
            negotiationRetries: Number(this.voice.negotiationRetries || 0),
            peerRebuilds: Number(this.voice.rebuilds || 0),
            ctx: this.voice.audioContext?.state || 'none',
            playbackUnlocked: !!this.voice.playbackUnlocked,
        }, 'INFO');
        for (const [peer, entry] of this.voice.peerConnections) {
            const stats = entry.lastStats || {};
            this.voiceDiag('call-summary-peer', {
                peer,
                ...this.voicePeerSnapshot(peer),
                inBytes: stats.inBytes ?? entry.lastInboundBytes ?? '',
                outBytes: stats.outBytes ?? entry.lastOutboundBytes ?? '',
                inPackets: stats.inPackets ?? '',
                outPackets: stats.outPackets ?? '',
                selectedPair: stats.candidatePair
                    ? `${stats.candidatePair.localLabel || ''}<->${stats.candidatePair.remoteLabel || ''}`
                    : '',
                iceRestarts: Number(entry.iceRestartCount || 0),
                exhausted: !!entry.linkRecoveryExhausted,
            }, entry.linkRecoveryExhausted ? 'WARN' : 'INFO');
        }
        this.finishVoiceCallQuality(roomId, track, connectedAt);
    }

    // Из конца звонка: по пирам собираем вердикт, пишем `call-quality` и шлём отчёт.
    finishVoiceCallQuality(roomId, track, connectedAt) {
        const talkMs = connectedAt ? Date.now() - connectedAt : 0;
        const peers = [];
        for (const [peer, entry] of this.voice.peerConnections) {
            const verdict = this.voiceCallVerdict(entry);
            if (!verdict.q) continue;
            const stats = entry.lastStats || {};
            const row = {
                peer,
                bad: verdict.bad,
                reasons: verdict.reasons,
                relayed: !!entry.relayed,
                selectedPair: stats.candidatePair
                    ? `${stats.candidatePair.localLabel || ''}<->${stats.candidatePair.remoteLabel || ''}`
                    : '',
                ...verdict.q,
            };
            peers.push(row);
            this.voiceDiag('call-quality', {
                peer, verdict: verdict.bad ? 'BAD' : 'ok', reasons: verdict.reasons.join(',') || '-',
                relayed: row.relayed, ...verdict.q,
            }, verdict.bad ? 'WARN' : 'INFO');
        }
        if (!peers.length || talkMs < 15000) return;
        void this.sendVoiceQualityReport({
            roomId, roomType: this.voice.roomType || '', talkMs, outcome: track?.outcome || '', peers,
        });
    }

    // Names the candidate pair actually carrying media, which is the difference
    // between "ICE said connected" and "audio has a path". Read once per successful
    // connect, so it costs one getStats() call per peer per call.
    // Запоминает, идёт ли медиа пира через TURN-ретранслятор, и при смене пути
    // переставляет лимиты видео (voiceVideoBudget режет их под потолок ретранслятора).
    noteVoicePeerPath(peer, entry, local, remote) {
        if (!entry || (!local && !remote)) return;
        const relayed = local?.candidateType === 'relay' || remote?.candidateType === 'relay';
        if (entry.relayed === relayed) return;
        entry.relayed = relayed;
        this.voiceDiag('media-path', { peer, relayed, local: local?.candidateType || '?', remote: remote?.candidateType || '?' });
        void this.ensureVoiceSenderLimits?.(entry);
    }

    async reportVoiceSelectedPair(peer) {
        const entry = this.voice.peerConnections.get(peer);
        if (!entry?.pc?.getStats) return;
        try {
            const stats = await entry.pc.getStats();
            const byId = new Map();
            let pair = null;
            stats.forEach(report => {
                byId.set(report.id, report);
                if (report.type === 'candidate-pair' && (report.selected || report.state === 'succeeded' && report.nominated)) {
                    pair = report;
                }
            });
            if (!pair) return;
            const local = byId.get(pair.localCandidateId);
            const remote = byId.get(pair.remoteCandidateId);
            this.noteVoicePeerPath(peer, entry, local, remote);
            this.voiceDiag('selected-pair', {
                peer,
                local: local ? `${local.candidateType}/${local.protocol}` : '?',
                remote: remote ? `${remote.candidateType}/${remote.protocol}` : '?',
                rtt: pair.currentRoundTripTime ?? '',
                bytesIn: pair.bytesReceived ?? '',
                bytesOut: pair.bytesSent ?? '',
            }, 'SUCCESS');
        } catch (error) {
            this.voiceDiag('selected-pair-failed', { peer, error: error?.message || String(error) }, 'WARN');
        }
    }

    voiceTrace(stage, details = {}, level = 'INFO') {
        if (!this.voiceTraceEnabled) return;
        const ts = new Date().toLocaleTimeString();
        const compact = this.formatVoiceDetails(details);
        const message = compact ? `${stage} ${compact}` : stage;
        this.voice.traceLines = Array.isArray(this.voice.traceLines) ? this.voice.traceLines : [];
        this.voice.traceLines.push({ ts, level, stage, message });
        if (this.voice.traceLines.length > 14) {
            this.voice.traceLines.splice(0, this.voice.traceLines.length - 14);
        }
        this.addLogEntry({ type: level, msg: `[VOICE] ${message}`, ts });
        try {
            const fn = level === 'ERROR' ? console.error : level === 'WARN' ? console.warn : console.debug;
            fn?.('[VOICE]', stage, details);
        } catch (e) {}
    }
});
