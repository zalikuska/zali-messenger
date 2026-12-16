// Новогодний салют: образец события хаба. Интерфейс — холст, звуки — файлы из
// пакета, сеть — zali.event: общий счётчик, залпы других участников и сигнал
// оператора `{"type": "finale"}`.
(function () {
    'use strict';
    var GOAL = 1000;
    var canvas = document.getElementById('sky');
    var ctx = canvas.getContext('2d');
    var sparks = [], rockets = [], labels = [];
    var audio = null, sounds = {};
    var total = 0, finaleDone = false, lastShot = 0;

    function resize() {
        var scale = window.devicePixelRatio || 1;
        canvas.width = innerWidth * scale;
        canvas.height = innerHeight * scale;
        ctx.setTransform(scale, 0, 0, scale, 0, 0);
    }
    addEventListener('resize', resize);
    resize();

    function play(name, volume) {
        if (!audio || !sounds[name]) return;
        var source = audio.createBufferSource();
        var gain = audio.createGain();
        source.buffer = sounds[name];
        gain.gain.value = volume === undefined ? 1 : volume;
        source.connect(gain).connect(audio.destination);
        source.start();
    }

    function loadSounds() {
        var Context = window.AudioContext || window.webkitAudioContext;
        if (!Context) return Promise.resolve();
        audio = new Context();
        audio.resume();
        return Promise.all(['launch', 'burst', 'fanfare'].map(function (name) {
            return zali.assets.read(name + '.wav')
                .then(function (bytes) { return new Promise(function (ok, fail) { audio.decodeAudioData(bytes.slice().buffer, ok, fail); }); })
                .then(function (buffer) { sounds[name] = buffer; });
        }));
    }

    // x, y — доли неба: залп выглядит одинаково на любом экране.
    function shoot(x, y, hue, who, volume) {
        rockets.push({ x: x * innerWidth, y: innerHeight, to: y * innerHeight, hue: hue, who: who, volume: volume });
        play('launch', volume * .6);
    }

    function burst(rocket) {
        for (var i = 0; i < 70; i += 1) {
            var angle = Math.random() * Math.PI * 2, speed = 1 + Math.random() * 4.2;
            sparks.push({ x: rocket.x, y: rocket.to, vx: Math.cos(angle) * speed, vy: Math.sin(angle) * speed, life: 1, hue: rocket.hue });
        }
        if (rocket.who) labels.push({ x: rocket.x, y: rocket.to, text: rocket.who, life: 1.6 });
        play('burst', rocket.volume);
    }

    function frame() {
        var styles = getComputedStyle(document.body);
        ctx.clearRect(0, 0, innerWidth, innerHeight);
        rockets = rockets.filter(function (r) {
            r.y -= 9;
            ctx.fillStyle = 'hsl(' + r.hue + ' 90% 60%)';
            ctx.fillRect(r.x - 2, r.y, 4, 14);
            if (r.y > r.to) return true;
            burst(r);
            return false;
        });
        sparks = sparks.filter(function (s) {
            s.x += s.vx; s.y += s.vy; s.vy += .045; s.vx *= .985; s.life -= .014;
            ctx.fillStyle = 'hsl(' + s.hue + ' 90% 58% / ' + Math.max(0, s.life) + ')';
            ctx.beginPath(); ctx.arc(s.x, s.y, 2.4, 0, Math.PI * 2); ctx.fill();
            return s.life > 0;
        });
        ctx.font = '700 13px ' + styles.fontFamily;
        ctx.textAlign = 'center';
        labels = labels.filter(function (l) {
            l.y -= .35; l.life -= .012;
            ctx.globalAlpha = Math.max(0, Math.min(1, l.life));
            ctx.fillStyle = styles.color;
            ctx.fillText(l.text, l.x, l.y);
            ctx.globalAlpha = 1;
            return l.life > 0;
        });
        requestAnimationFrame(frame);
    }

    function finale() {
        if (finaleDone) return;
        finaleDone = true;
        play('fanfare', 1);
        document.getElementById('hint').textContent = 'Финальный салют!';
        for (var i = 0; i < 14; i += 1) {
            setTimeout(function (n) { shoot(.1 + Math.random() * .8, .12 + Math.random() * .45, (n * 47) % 360, '', .35); }.bind(null, i), i * 260);
        }
    }

    function setTotal(value) {
        total = Math.max(total, Number(value) || 0);
        document.getElementById('total').textContent = total.toLocaleString('ru-RU');
        document.getElementById('fill').style.width = Math.min(100, total / GOAL * 100) + '%';
        if (total >= GOAL) finale();
    }

    function setOnline(count) {
        document.getElementById('online').textContent = 'Сейчас участвуют: ' + count;
    }

    function fail(error) {
        document.getElementById('online').textContent = error && error.code === 'not_live'
            ? 'Событие закончилось' : 'Нет связи с сервером';
    }

    function refresh() {
        zali.event.state({ top: 'salvos' }).then(function (state) {
            setTotal(state.counters.salvos);
            setOnline(state.online);
            var list = document.getElementById('top');
            list.textContent = '';
            (state.top || []).slice(0, 5).forEach(function (row) {
                var item = document.createElement('li');
                item.textContent = row.user;
                var value = document.createElement('b');
                value.textContent = row.value;
                item.appendChild(value);
                list.appendChild(item);
            });
        }).catch(fail);
    }

    canvas.addEventListener('pointerdown', function (event) {
        var now = Date.now();
        if (now - lastShot < 260) return; // сервер принимает до 5 сообщений в секунду
        lastShot = now;
        var x = event.clientX / innerWidth, y = Math.min(.8, event.clientY / innerHeight);
        var hue = Math.floor(Math.random() * 360);
        shoot(x, y, hue, '', 1);
        zali.event.add('salvos', 1).then(function (r) { setTotal(r.total); }).catch(fail);
        zali.event.send({ x: x, y: y, hue: hue }).catch(function () {});
    });

    zali.on('event-message', function (message) {
        var data = message.data || {};
        if (message.from === null) {
            if (data.type === 'finale') finale();
            return;
        }
        shoot(Number(data.x) || .5, Number(data.y) || .3, Number(data.hue) || 0, String(message.from), .45);
    });
    zali.on('event-state', function (state) {
        setTotal(state.counters.salvos);
        setOnline(state.online);
    });

    document.getElementById('goal').textContent = GOAL.toLocaleString('ru-RU');
    document.getElementById('go').addEventListener('click', function () {
        document.getElementById('start').hidden = true;
        // Звук разрешён только после нажатия внутри события.
        loadSounds().catch(function () {});
        zali.event.join().then(function (state) {
            setTotal(state.counters.salvos);
            setOnline(state.online);
            refresh();
            setInterval(refresh, 8000);
        }).catch(fail);
    });
    requestAnimationFrame(frame);
}());
