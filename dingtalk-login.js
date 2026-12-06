'use strict';

// 在钉钉登录页(login.dingtalk.com)上用账号密码完成登录。
//
// 三个关键点（都是踩过的坑）：
// 1. 定位：钉钉把多个页面模板塞在同一 DOM 里，隐藏元素也有 getBoundingClientRect 尺寸，
//    只按尺寸找元素会命中隐藏模板。一律用 elementFromPoint 验证“中心点真的能点到”。
// 2. 输入：原生 setter + input 事件不会更新钉钉前端的受控状态（“下一步”按钮一直是灰的），
//    必须 mouse.click 聚焦后用 keyboard.type 真实键入。
// 3. 点击：用 page.mouse.click（isTrusted=true），不用 DOM el.click()。

// 在页面内查找“中心点命中自身”的元素；返回 {x,y,w,h,text} 或 null
async function hit(t, selector, opt) {
  return await t.evaluate(({ selector, opt }) => {
    opt = opt || {};
    for (const el of document.querySelectorAll(selector)) {
      const r = el.getBoundingClientRect();
      if (!(r.width > 0 && r.height > 0)) continue;
      if (opt.minW && r.width < opt.minW) continue;
      if (opt.maxW && r.width > opt.maxW) continue;
      if (opt.text !== undefined && (el.textContent || '').trim() !== opt.text) continue;
      if (opt.textRe && !new RegExp(opt.textRe).test(el.textContent || '')) continue;
      if (opt.placeholderRe && !new RegExp(opt.placeholderRe).test(el.placeholder || '')) continue;
      if (opt.childrenText !== undefined) {
        const hasTextChildren = [...el.children].some((c) => (c.textContent || '').trim());
        if (hasTextChildren !== opt.childrenText) continue;
      }
      if (opt.type && el.type !== opt.type) continue;
      const s = getComputedStyle(el);
      if (s.visibility === 'hidden' || s.display === 'none' || s.opacity === '0') continue;
      const cx = r.x + r.width / 2, cy = r.y + r.height / 2;
      if (cx < 0 || cy < 0 || cx >= innerWidth || cy >= innerHeight) continue;
      const top = document.elementFromPoint(cx, cy);
      if (!top || !(top === el || el.contains(top) || top.contains(el))) continue;
      return { x: cx, y: cy, w: Math.round(r.width), h: Math.round(r.height), text: (el.textContent || '').trim().slice(0, 20) };
    }
    return null;
  }, { selector, opt: opt || {} }).catch(() => null);
}

// 读取命中元素的当前 value（用于确认输入真的进去了）
async function readValue(t, selector, opt) {
  return await t.evaluate(({ selector, opt }) => {
    opt = opt || {};
    for (const el of document.querySelectorAll(selector)) {
      const r = el.getBoundingClientRect();
      if (!(r.width > 0 && r.height > 0)) continue;
      if (opt.minW && r.width < opt.minW) continue;
      if (opt.placeholderRe && !new RegExp(opt.placeholderRe).test(el.placeholder || '')) continue;
      if (opt.type && el.type !== opt.type) continue;
      const s = getComputedStyle(el);
      if (s.visibility === 'hidden' || s.display === 'none' || s.opacity === '0') continue;
      const cx = r.x + r.width / 2, cy = r.y + r.height / 2;
      const top = document.elementFromPoint(cx, cy);
      if (!top || !(top === el || el.contains(top) || top.contains(el))) continue;
      return el.value;
    }
    return null;
  }, { selector, opt: opt || {} }).catch(() => null);
}

const FIELD = {
  tel: { type: 'tel', placeholderRe: '手机号码|手机号', minW: 80 },
  password: { type: 'password', minW: 80 },
};
const BTN = 'div,button,[role="button"]';

// 判断页面上是否存在滑块/验证码
async function captchaPresent(t) {
  return t.evaluate(() => {
    const txt = (document.body.innerText || '').slice(0, 3000);
    if (/拖动滑块|滑块验证|安全验证/.test(txt)) return true;
    return !!document.querySelector('iframe[src*="captcha"], iframe[src*="punish"], [class*="slider_verify"], [id*="nc_"]');
  }).catch(() => false);
}

// t: 打开中的钉钉登录页(Page)；acct: { account, password }
// 返回 { ok: true } 或 { ok:false, reason, captcha? }
async function accountPasswordLogin(t, acct) {
  const log = (m) => console.log(`[${new Date().toISOString()}] [账密] ${m}`);

  // 1. 切「账号登录」tab
  let tab = await hit(t, 'div,span,li,a', { text: '账号登录', maxW: 200 });
  if (!tab) return { ok: false, reason: '未找到「账号登录」标签' };
  await t.mouse.click(tab.x, tab.y);
  log('已切到「账号登录」tab');
  await t.waitForTimeout(2500);

  // 2. 勾选「自动登录」（只勾这一个；勾「开启免密登录」会弹 Windows 安全中心）
  const auto = await hit(t, 'label,span,div', { textRe: '自动登录', maxW: 400 });
  if (auto) {
    await t.mouse.click(auto.x, auto.y);
    log('已点击「自动登录」选项');
    await t.waitForTimeout(500);
  }

  // 3. 真实键盘输入手机号
  const phone = await hit(t, 'input', FIELD.tel);
  if (!phone) return { ok: false, reason: '未找到可见的手机号输入框' };
  await t.mouse.click(phone.x, phone.y);
  await t.waitForTimeout(400);
  await t.keyboard.press('Control+A');
  await t.keyboard.press('Delete');
  await t.keyboard.type(acct.account, { delay: 60 });
  await t.waitForTimeout(800);
  const phoneVal = await readValue(t, 'input', FIELD.tel);
  if (!phoneVal || phoneVal.replace(/\D/g, '').length < 6) {
    return { ok: false, reason: '手机号未成功输入（当前长度 ' + String((phoneVal || '').length) + '）' };
  }
  log('手机号已输入（长度 ' + String(phoneVal.length) + '）');

  // 4. 点「下一步」
  const next = await hit(t, BTN, { text: '下一步', minW: 200, maxW: 520 });
  if (!next) {
    await t.keyboard.press('Enter');
    log('未定位到「下一步」按钮，改用回车提交');
  } else {
    await t.mouse.click(next.x, next.y);
    log('已点击「下一步」');
  }
  await t.waitForTimeout(3500);

  if (await captchaPresent(t)) {
    return { ok: false, reason: '提交手机号后触发滑块/安全验证', captcha: true };
  }

  // 5. 密码框出现？（仍无密码框时再提交一次）
  let pwd = await hit(t, 'input', FIELD.password);
  if (!pwd) {
    const next2 = await hit(t, BTN, { text: '下一步', minW: 200, maxW: 520 });
    if (next2) await t.mouse.click(next2.x, next2.y); else await t.keyboard.press('Enter');
    await t.waitForTimeout(3000);
    pwd = await hit(t, 'input', FIELD.password);
  }
  if (!pwd) return { ok: false, reason: '密码输入框未出现' };

  // 6. 真实键盘输入密码
  await t.mouse.click(pwd.x, pwd.y);
  await t.waitForTimeout(300);
  await t.keyboard.press('Control+A');
  await t.keyboard.press('Delete');
  await t.keyboard.type(acct.password, { delay: 60 });
  await t.waitForTimeout(800);
  const pwdVal = await readValue(t, 'input', FIELD.password);
  if (!pwdVal) return { ok: false, reason: '密码未成功输入' };
  log('密码已输入');

  // 7. 点「登录」
  const login = await hit(t, BTN, { text: '登录', minW: 150, maxW: 520 });
  if (!login) {
    await t.keyboard.press('Enter');
    log('未定位到「登录」按钮，改用回车提交');
  } else {
    await t.mouse.click(login.x, login.y);
    log('已点击「登录」');
  }
  await t.waitForTimeout(6000);

  // 8. 登录后滑块检测
  if (await captchaPresent(t)) {
    return { ok: false, reason: '登录后触发安全验证，需要人工处理', captcha: true };
  }

  return { ok: true };
}

module.exports = { accountPasswordLogin };
