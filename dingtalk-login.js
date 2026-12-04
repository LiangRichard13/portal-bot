'use strict';

// 在钉钉登录页(login.dingtalk.com)上用账号密码完成登录。
// 关键：所有点击都用 page.mouse.click（真实可信输入，isTrusted=true），
// 不用 DOM el.click()（合成点击 isTrusted=false，钉钉会静默忽略）。

const PAGE = {
  locateTabAccount() {
    const els = [...document.querySelectorAll('div,span,button,li,a')];
    const el = els.find((e) => {
      const t = (e.textContent || '').trim();
      if (!/^账号登录$/.test(t)) return false;
      const hasTextChildren = [...e.children].some((c) => (c.textContent || '').trim());
      return !hasTextChildren;
    });
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  },
  locateOption(prefix) {
    const els = [...document.querySelectorAll('label, span, div')];
    const el = els.find((e) => {
      const txt = (e.textContent || '').trim();
      return e.children.length === 0 && txt.startsWith(prefix) && txt.length < 20;
    });
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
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
  locatePanelButton(text) {
    const els = [...document.querySelectorAll('div,button,[role="button"]')];
    const cands = els.filter((e) => {
      const r = e.getBoundingClientRect();
      const s = getComputedStyle(e);
      const t = (e.innerText || '').trim();
      return t === text && r.width > 100 && r.width < 520 &&
        r.x > 300 && r.x < 1000 && r.y > 80 && r.y < 820 &&
        s.display !== 'none' && s.visibility !== 'hidden';
    });
    if (!cands.length) return null;
    const r = cands[0].getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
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
  // 1. 切「账号登录」tab（真实坐标点击）
  const tab = await t.evaluate(PAGE.locateTabAccount).catch(() => null);
  if (!tab) return { ok: false, reason: '未找到「账号登录」标签' };
  await t.mouse.click(tab.x, tab.y);
  await t.waitForTimeout(2500);

  // 2. 勾选「自动登录」（只勾这一个；勾「开启免密登录」会弹 Windows 安全中心）
  const auto = await t.evaluate(PAGE.locateOption, '自动登录').catch(() => null);
  if (auto) await t.mouse.click(auto.x, auto.y);
  await t.waitForTimeout(500);

  // 3. 填手机号
  const filledPhone = await t.evaluate(PAGE.fillVisibleInput, {
    type: 'tel', placeholderRe: '手机', value: acct.account,
  }).catch(() => false);
  if (!filledPhone) return { ok: false, reason: '未找到手机号输入框' };
  await t.waitForTimeout(1000);

  // 4. 点「下一步」
  const next = await t.evaluate(PAGE.locatePanelButton, '下一步').catch(() => null);
  if (!next) { await t.keyboard.press('Enter'); } else { await t.mouse.click(next.x, next.y); }
  await t.waitForTimeout(2500);

  // 5. 滑块/验证码检测
  if (await t.evaluate(PAGE.captchaPresent).catch(() => false)) {
    return { ok: false, reason: '触发滑块/安全验证（提交手机号后）', captcha: true };
  }

  // 6. 密码框出现？
  let hasPwd = await t.evaluate(PAGE.hasPasswordInput).catch(() => false);
  if (!hasPwd) {
    const next2 = await t.evaluate(PAGE.locatePanelButton, '下一步').catch(() => null);
    if (next2) await t.mouse.click(next2.x, next2.y); else await t.keyboard.press('Enter');
    await t.waitForTimeout(2500);
    hasPwd = await t.evaluate(PAGE.hasPasswordInput).catch(() => false);
  }
  if (!hasPwd) return { ok: false, reason: '密码输入框未出现' };

  // 7. 填密码并点「登录」
  await t.evaluate(PAGE.fillPassword, acct.password).catch(() => {});
  await t.waitForTimeout(600);
  const login = await t.evaluate(PAGE.locatePanelButton, '登录').catch(() => null);
  if (!login) { await t.keyboard.press('Enter'); } else { await t.mouse.click(login.x, login.y); }
  await t.waitForTimeout(4000);

  // 8. 登录后滑块检测
  if (await t.evaluate(PAGE.captchaPresent).catch(() => false)) {
    return { ok: false, reason: '登录后触发安全验证，需要人工处理', captcha: true };
  }

  return { ok: true };
}

module.exports = { accountPasswordLogin };
