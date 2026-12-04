'use strict';

// 在钉钉登录页(login.dingtalk.com)上用账号密码完成登录。
// 页面约定：视口 1280x900；优先 DOM 文本定位，键盘 Enter 作为兜底提交。

const PAGE = {
  clickTabAccount() {
    const els = [...document.querySelectorAll('div,span,button,li,a')];
    const el = els.find((e) => {
      const t = (e.textContent || '').trim();
      if (!/^账号登录$/.test(t)) return false;
      // 叶子节点，或子节点均无文本（兼容 tab 内有装饰元素的情况）
      const hasTextChildren = [...e.children].some((c) => (c.textContent || '').trim());
      return !hasTextChildren;
    });
    if (!el) return false;
    const b = el.getBoundingClientRect();
    const opts = { bubbles: true, cancelable: true, clientX: b.x + b.width / 2, clientY: b.y + b.height / 2, button: 0 };
    for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) {
      el.dispatchEvent(new MouseEvent(type, opts));
    }
    return true;
  },
  checkOption(prefix) {
    const els = [...document.querySelectorAll('label, span, div')];
    const el = els.find((e) => {
      const txt = (e.textContent || '').trim();
      return e.children.length === 0 && txt.startsWith(prefix) && txt.length < 20;
    });
    if (el) { (el.closest('label') || el.parentElement || el).click(); return true; }
    return false;
  },
  fillVisibleInput(args) {
    const els = [...document.querySelectorAll('input[type="' + args.type + '"]')];
    const el = els.find((e) => {
      const r = e.getBoundingClientRect();
      if (!(r.width > 50)) return false;
      return args.placeholderRe ? new RegExp(args.placeholderRe).test(e.placeholder || '') : true;
    });
    if (!el) return false;
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
    setter.call(el, args.value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  },
  clickPanelButton(text) {
    const els = [...document.querySelectorAll('div,button,[role="button"]')];
    const cands = els.filter((e) => {
      const r = e.getBoundingClientRect();
      const s = getComputedStyle(e);
      const t = (e.innerText || '').trim();
      return t === text && r.width > 100 && r.width < 520 &&
        r.x > 300 && r.x < 1000 && r.y > 80 && r.y < 820 &&
        s.display !== 'none' && s.visibility !== 'hidden';
    });
    if (cands.length) { cands[0].click(); return true; }
    return false;
  },
  hasPasswordInput() {
    return [...document.querySelectorAll('input[type="password"]')].some((e) => {
      const r = e.getBoundingClientRect();
      return r.width > 100;
    });
  },
  fillPassword(value) {
    const el = [...document.querySelectorAll('input[type="password"]')].find((e) => {
      const r = e.getBoundingClientRect();
      return r.width > 100;
    });
    if (!el) return false;
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
    setter.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    return true;
  },
  captchaPresent() {
    const txt = (document.body.innerText || '').slice(0, 3000);
    if (/拖动滑块|滑块验证|安全验证/.test(txt)) return true;
    return !!document.querySelector(
      'iframe[src*="captcha"], iframe[src*="punish"], [class*="slider_verify"], [id*="nc_"]'
    );
  },
};

// t: 打开中的钉钉登录页(Page)；acct: { account, password }
// 返回 { ok } 或 { ok:false, reason, captcha? }
async function accountPasswordLogin(t, acct) {
  // 1. 切「账号登录」tab
  const switched = await t.evaluate(PAGE.clickTabAccount).catch(() => false);
  if (!switched) return { ok: false, reason: '未找到「账号登录」标签' };
  await t.waitForTimeout(2500);

  // 2. 只勾选「自动登录」。
  //    注意：不要勾选「开启免密登录(通行密钥)」——WebAuthn 注册会弹 Windows 安全中心
  //    系统级弹窗（选择保存通行密钥位置），无人值守场景下会卡死流程。
  await t.evaluate(PAGE.checkOption, '自动登录').catch(() => {});
  await t.waitForTimeout(500);

  // 3. 填手机号
  const filledPhone = await t.evaluate(PAGE.fillVisibleInput, {
    type: 'tel', placeholderRe: '手机', value: acct.account,
  }).catch(() => false);
  if (!filledPhone) return { ok: false, reason: '未找到手机号输入框' };
  await t.waitForTimeout(1000);

  // 4. 提交手机号 → 「下一步」
  const clickedNext = await t.evaluate(PAGE.clickPanelButton, '下一步').catch(() => false);
  if (!clickedNext) await t.keyboard.press('Enter');
  await t.waitForTimeout(2500);

  // 5. 滑块/验证码检测
  if (await t.evaluate(PAGE.captchaPresent).catch(() => false)) {
    return { ok: false, reason: '触发滑块/安全验证（提交手机号后）', captcha: true };
  }

  // 6. 密码框出现？
  let hasPwd = await t.evaluate(PAGE.hasPasswordInput).catch(() => false);
  if (!hasPwd) {
    const clickedNext2 = await t.evaluate(PAGE.clickPanelButton, '下一步').catch(() => false);
    if (!clickedNext2) await t.keyboard.press('Enter');
    await t.waitForTimeout(2500);
    hasPwd = await t.evaluate(PAGE.hasPasswordInput).catch(() => false);
  }
  if (!hasPwd) return { ok: false, reason: '密码输入框未出现' };

  // 7. 填密码并提交
  await t.evaluate(PAGE.fillPassword, acct.password).catch(() => {});
  await t.waitForTimeout(600);
  const clickedLogin = await t.evaluate(PAGE.clickPanelButton, '登录').catch(() => false);
  if (!clickedLogin) await t.keyboard.press('Enter');
  await t.waitForTimeout(4000);

  // 8. 登录后滑块检测
  if (await t.evaluate(PAGE.captchaPresent).catch(() => false)) {
    return { ok: false, reason: '登录后触发安全验证，需要人工处理', captcha: true };
  }

  return { ok: true };
}

module.exports = { accountPasswordLogin };
