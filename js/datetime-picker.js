/*
  TimelineMapViewer - Google Calendar 風の日時ピッカー
  対象 <input type="text"> に attachDatetimePicker(el) で有効化。
  値のフォーマット: "YYYY-MM-DDTHH:MM"（Date.parse がローカル時刻として解釈）
  スタイル名前空間: .dtp-*
*/
(function () {
  const WEEK_JA = ['日', '月', '火', '水', '木', '金', '土'];

  let activePopup = null;

  const pad = n => String(n).padStart(2, '0');
  const fmt = d => `${d.getFullYear()}-${pad(d.getMonth()+1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
  const parseValue = v => {
    if (!v) return null;
    const t = Date.parse(v);
    return Number.isFinite(t) ? new Date(t) : null;
  };

  function closeActive() {
    if (!activePopup) return;
    activePopup.remove();
    activePopup = null;
    document.removeEventListener('mousedown', onDocClick, true);
    document.removeEventListener('keydown', onKey, true);
    window.removeEventListener('resize', closeActive, true);
    window.removeEventListener('scroll', closeActive, true);
  }
  function onDocClick(e) {
    if (!activePopup) return;
    if (activePopup.contains(e.target)) return;
    if (e.target === activePopup._input) return;
    closeActive();
  }
  function onKey(e) { if (e.key === 'Escape') closeActive(); }

  function openPicker(input) {
    // 同じ input を再度クリック → 閉じる
    if (activePopup && activePopup._input === input) { closeActive(); return; }
    closeActive();

    const initial = parseValue(input.value) || new Date();
    let view = new Date(initial.getFullYear(), initial.getMonth(), 1);
    let selected = new Date(
      initial.getFullYear(), initial.getMonth(), initial.getDate(),
      initial.getHours(), initial.getMinutes()
    );

    const popup = document.createElement('div');
    popup.className = 'dtp-popup';
    popup._input = input;
    document.body.appendChild(popup);
    activePopup = popup;

    function buildDays() {
      const y = view.getFullYear(), m = view.getMonth();
      const startDow = new Date(y, m, 1).getDay();
      const daysInMonth = new Date(y, m + 1, 0).getDate();
      const today = new Date();
      const cells = [];
      for (let i = 0; i < startDow; i++) cells.push(`<span class="dtp-day dtp-outside"></span>`);
      for (let d = 1; d <= daysInMonth; d++) {
        const isToday = today.getFullYear()===y && today.getMonth()===m && today.getDate()===d;
        const isSel = selected.getFullYear()===y && selected.getMonth()===m && selected.getDate()===d;
        const dow = new Date(y, m, d).getDay();
        const cls = ['dtp-day'];
        if (isToday) cls.push('dtp-today');
        if (isSel) cls.push('dtp-sel');
        if (dow === 0) cls.push('dtp-sun');
        if (dow === 6) cls.push('dtp-sat');
        cells.push(`<button type="button" class="${cls.join(' ')}" data-y="${y}" data-m="${m}" data-d="${d}">${d}</button>`);
      }
      return cells.join('');
    }

    function render() {
      popup.innerHTML = `
        <div class="dtp-head">
          <button type="button" class="dtp-nav" data-nav="prev-y" title="前の年">&laquo;</button>
          <button type="button" class="dtp-nav" data-nav="prev-m" title="前の月">&lsaquo;</button>
          <div class="dtp-title">${view.getFullYear()}年 ${view.getMonth()+1}月</div>
          <button type="button" class="dtp-nav" data-nav="next-m" title="次の月">&rsaquo;</button>
          <button type="button" class="dtp-nav" data-nav="next-y" title="次の年">&raquo;</button>
        </div>
        <div class="dtp-week">${WEEK_JA.map((w,i)=>`<span class="${i===0?'dtp-sun':i===6?'dtp-sat':''}">${w}</span>`).join('')}</div>
        <div class="dtp-grid">${buildDays()}</div>
        <div class="dtp-time">
          <span class="dtp-time-label">時刻</span>
          <select class="dtp-hh">${Array.from({length:24},(_,h)=>`<option value="${h}"${h===selected.getHours()?' selected':''}>${pad(h)}</option>`).join('')}</select>
          <span>:</span>
          <select class="dtp-mm">${Array.from({length:60},(_,mi)=>`<option value="${mi}"${mi===selected.getMinutes()?' selected':''}>${pad(mi)}</option>`).join('')}</select>
        </div>
        <div class="dtp-foot">
          <button type="button" class="dtp-btn" data-act="today">今日</button>
          <button type="button" class="dtp-btn" data-act="clear">削除</button>
          <button type="button" class="dtp-btn dtp-primary" data-act="ok">決定</button>
        </div>
      `;

      popup.querySelectorAll('[data-nav]').forEach(b => b.addEventListener('click', () => {
        const n = b.dataset.nav;
        let dy = 0, dm = 0;
        if (n === 'prev-y') dy = -1;
        else if (n === 'next-y') dy = 1;
        else if (n === 'prev-m') dm = -1;
        else if (n === 'next-m') dm = 1;
        // view を移動 → selected も同月・同日（末日で clamp）に追随させる
        // これをやらないと年月ナビだけ動かして「決定」した時、旧 selected が保存されてしまう
        view = new Date(view.getFullYear() + dy, view.getMonth() + dm, 1);
        const daysInNewMonth = new Date(view.getFullYear(), view.getMonth() + 1, 0).getDate();
        const newDay = Math.min(selected.getDate(), daysInNewMonth);
        selected = new Date(view.getFullYear(), view.getMonth(), newDay, selected.getHours(), selected.getMinutes());
        render();
      }));
      popup.querySelectorAll('.dtp-day[data-y]').forEach(d => d.addEventListener('click', () => {
        const y = +d.dataset.y, m = +d.dataset.m, dd = +d.dataset.d;
        selected = new Date(y, m, dd, selected.getHours(), selected.getMinutes());
        view = new Date(y, m, 1);
        render();
      }));
      popup.querySelector('.dtp-hh').addEventListener('change', e => {
        selected.setHours(parseInt(e.target.value, 10));
      });
      popup.querySelector('.dtp-mm').addEventListener('change', e => {
        selected.setMinutes(parseInt(e.target.value, 10));
      });
      popup.querySelectorAll('[data-act]').forEach(b => b.addEventListener('click', () => {
        const act = b.dataset.act;
        if (act === 'today') {
          const now = new Date();
          selected = new Date(now.getFullYear(), now.getMonth(), now.getDate(), now.getHours(), now.getMinutes());
          view = new Date(now.getFullYear(), now.getMonth(), 1);
          render();
        } else if (act === 'clear') {
          input.value = '';
          input.dispatchEvent(new Event('change', { bubbles: true }));
          closeActive();
        } else if (act === 'ok') {
          input.value = fmt(selected);
          input.dispatchEvent(new Event('change', { bubbles: true }));
          closeActive();
        }
      }));
    }

    // 位置決定（入力欄の直下、画面外なら反転）
    const r = input.getBoundingClientRect();
    popup.style.left = r.left + 'px';
    popup.style.top = (r.bottom + 4) + 'px';
    render();
    const pr = popup.getBoundingClientRect();
    if (pr.right > window.innerWidth - 8) {
      popup.style.left = Math.max(8, window.innerWidth - pr.width - 8) + 'px';
    }
    if (pr.bottom > window.innerHeight - 8) {
      popup.style.top = Math.max(8, r.top - pr.height - 4) + 'px';
    }

    document.addEventListener('mousedown', onDocClick, true);
    document.addEventListener('keydown', onKey, true);
    window.addEventListener('resize', closeActive, true);
    window.addEventListener('scroll', closeActive, true);
  }

  function attachDatetimePicker(input) {
    if (!input) return;
    input.readOnly = true;
    input.classList.add('dtp-input');
    input.autocomplete = 'off';
    input.addEventListener('click', () => openPicker(input));
    input.addEventListener('keydown', e => {
      if (e.key === 'Enter' || e.key === ' ' || e.key === 'ArrowDown') {
        e.preventDefault();
        openPicker(input);
      }
    });
  }

  window.attachDatetimePicker = attachDatetimePicker;
})();
