/**
 * 全站登录条 + 微信网站登录回调分发。
 *
 * 关键约束(来自云认证文档):
 * 1. redirectTo 必须是站点根路径 —— 静态托管没有 history fallback,子路径回调会 404 丢 code。
 * 2. 回根路径时保留业务参数(尤其是分享链接的 sharecode),否则登录后裸域名访问会被拒。
 * 3. 无论回调成功、失败还是抛异常,都必须清掉 code/state/provider —— code 是一次性的,
 *    留在地址栏会在刷新时重放;清理时只删回调参数,不能整段清空 query(sharecode 必须保留)。
 * 4. 按 provider 精确分发到对应 handler,不要无条件调用两个回调。
 * 5. render() 会重写状态文案,错误提示必须在 render() 之后设置,否则会被「未登录」覆盖。
 */
import { cloud, currentSession, emitAuth, errorMessage, realUid } from '../lib/cloud';
import type { CloudSessionData } from '../lib/cloud';
import { invalidateProfile, loadProfile, onProfileChange } from '../lib/profile';

function el<T extends HTMLElement = HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (!node) throw new Error(`缺少元素 #${id}`);
  return node as T;
}

function status(text: string, kind: 'info' | 'error' = 'info'): void {
  const node = el('auth-status');
  node.textContent = text;
  node.dataset.kind = kind;
}

let activeSession: CloudSessionData = null;
let activeUid = '';

/**
 * 全站身份状态条。
 *  - 未登录:不是错误状态,明确告诉学生「可以照常学、记录在本机」,并给出去填本机身份的入口;
 *  - 已登录未绑定:只提示、不阻断课程学习(在线考试会单独拦截,因为成绩无法归属);
 *  - 查询失败:隐藏,不把网络问题误报成「你没绑定」。
 */
async function refreshIdentityBanner(session: CloudSessionData): Promise<void> {
  const banner = document.getElementById('identity-banner');
  const text = document.getElementById('identity-banner-text');
  const link = document.getElementById('identity-banner-link') as HTMLAnchorElement | null;
  if (!banner || !text || !link) return;

  if (!session) {
    banner.hidden = false;
    banner.dataset.kind = 'info';
    text.textContent = '未登录也能完整上课 · 进度、答题与错题自动保存在本机浏览器 · 填好班级/学号,导出备份即可交给教师';
    link.href = '/report/';
    link.textContent = '填写本机身份';
    return;
  }

  const state = await loadProfile(session);
  // 等数据库返回期间用户可能已经退出或换了账号,丢弃过期结果。
  if (realUid(activeSession) !== realUid(session)) return;
  if (!state.known || state.profile) {
    banner.hidden = true;
    return;
  }

  banner.hidden = false;
  banner.dataset.kind = 'warning';
  text.textContent = '登录成功,还差一步:绑定班级 / 学号 / 姓名,在线考试成绩才能记到你名下。课程学习不受影响。';
  link.href = '/account/';
  link.textContent = '去绑定档案';
}

function render(session: CloudSessionData): void {
  const loginBtn = el<HTMLButtonElement>('auth-login');
  const userBox = el('auth-user');

  if (!session) {
    activeUid = '';
    status('未登录 · 可照常学习(记录存本机)');
    loginBtn.hidden = false;
    userBox.hidden = true;
    el('auth-uid-box').hidden = true;
    emitAuth(null);
    void refreshIdentityBanner(null);
    return;
  }

  const uid = session.user.id ?? '';
  activeUid = uid;
  // 登录后只展示「已登录」，uid 不再直接显示在页面顶部（仍可用「复制 uid」按钮复制给教师登记权限）。
  status('已登录');
  loginBtn.hidden = true;
  userBox.hidden = false;
  // 隐藏节点保留 uid 文本，供「复制 uid」读取。
  el('auth-uid').textContent = uid;
  el('auth-uid-box').hidden = true;
  emitAuth(session);
  void refreshIdentityBanner(session);
  // 档案里的姓名 / 学号跟在登录信息后面；未绑定档案则保持「已登录」。
  void loadProfile(session).then((state) => {
    if (realUid(activeSession) !== realUid(session)) return;
    const profile = state.known ? state.profile : null;
    if (!profile) return;
    const bits = [profile.real_name?.trim(), profile.student_no?.trim()].filter(Boolean);
    if (bits.length > 0) status(`已登录 · ${bits.join(' · ')}`);
  });
}

const CALLBACK_KEYS = ['code', 'state', 'provider', 'error', 'error_code', 'error_description'];

/** 只删回调参数,保留 sharecode 等业务参数;无论回调成功与否都要执行。 */
function stripCallbackParams(): void {
  const url = new URL(location.href);
  let changed = false;
  for (const key of CALLBACK_KEYS) {
    if (url.searchParams.has(key)) {
      url.searchParams.delete(key);
      changed = true;
    }
  }
  if (changed) history.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`);
}

/** render() 会重写状态文案,错误提示必须在 render() 之后设置。 */
function renderWithError(session: CloudSessionData, message: string): void {
  render(session);
  status(message, 'error');
}

async function restoreAuth(): Promise<void> {
  const url = new URL(location.href);
  const hasCallback = CALLBACK_KEYS.some((key) => url.searchParams.has(key));

  if (!hasCallback) {
    render(await currentSession());
    return;
  }

  const provider = url.searchParams.get('provider');
  const callbackError = url.searchParams.get('error_description') ?? url.searchParams.get('error');

  // 关键:handler 需要读 location.search 里的 code/state,所以清理只能放在 finally,
  // 但必须保证成功 / 失败 / 抛异常三条路径都执行,否则刷新会重放一次性 code。
  try {
    if (callbackError) {
      renderWithError(await currentSession(), `登录未完成:${callbackError}。请重新点击「微信登录」。`);
      return;
    }
    if (provider !== 'wechat' && provider !== 'workbuddy') {
      renderWithError(await currentSession(), '授权回调缺少有效的登录方式,请重新登录。');
      return;
    }

    const handler =
      provider === 'wechat'
        ? cloud.auth.handleWechatWebCallback
        : cloud.auth.handleWorkBuddyCallback;

    if (typeof handler !== 'function') {
      renderWithError(await currentSession(), '当前 SDK 不支持此登录方式,请联系管理员。');
      return;
    }

    const result = await handler.call(cloud.auth);
    if (result.error) {
      renderWithError(await currentSession(), `登录失败:${errorMessage(result.error, '请重新登录')}`);
      return;
    }
    render(result.data ?? (await currentSession()));
  } finally {
    stripCallbackParams();
  }
}

async function copyUid(): Promise<void> {
  const uid = activeUid || el('auth-uid').textContent?.trim() || '';
  if (!uid) return;
  const button = el<HTMLButtonElement>('auth-copy');
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(uid);
    } else {
      const area = document.createElement('textarea');
      area.value = uid;
      area.style.position = 'fixed';
      area.style.opacity = '0';
      document.body.appendChild(area);
      area.select();
      document.execCommand('copy');
      area.remove();
    }
    button.textContent = '已复制 ✓';
    window.setTimeout(() => (button.textContent = '复制 uid'), 1800);
  } catch {
    // 剪贴板被拒绝时不再把 uid 横幅亮出来，改用对话框让用户手动复制。
    window.prompt('浏览器拒绝了剪贴板访问，请手动复制你的 uid：', uid);
  }
}

function bind(): void {
  el<HTMLButtonElement>('auth-login').addEventListener('click', async () => {
    const button = el<HTMLButtonElement>('auth-login');
    button.disabled = true;
    status('正在跳转微信登录…');

    const back = new URL(location.href);
    back.pathname = '/';
    back.hash = '';
    for (const key of CALLBACK_KEYS) back.searchParams.delete(key);

    try {
      const { data, error } = await cloud.auth.signInWithOAuth({
        provider: 'wechat',
        redirectTo: back.toString(),
      });
      if (error) {
        status(`无法发起登录:${errorMessage(error, '请稍后重试')}`, 'error');
        button.disabled = false;
        return;
      }
      // 必须同标签页跳转;PKCE 证明存在当前标签页的 sessionStorage 里。
      location.assign(data.url);
    } catch (error) {
      status(`无法发起登录:${errorMessage(error)}`, 'error');
      button.disabled = false;
    }
  });

  el<HTMLButtonElement>('auth-copy').addEventListener('click', () => void copyUid());

  el<HTMLButtonElement>('auth-logout').addEventListener('click', async () => {
    const uid = realUid(activeSession);
    const { error } = await cloud.auth.signOut();
    if (error) {
      status(`退出失败:${errorMessage(error)}`, 'error');
      return;
    }
    // 退出后本机课程数据保留,只丢弃「这个账号已绑定」的临时结论。
    if (uid) invalidateProfile(uid);
    render(null);
  });
}

/** 档案页保存 / 删除后,状态条与登录信息里的姓名学号立即跟着变,不用等刷新页面。 */
onProfileChange((profile) => {
  if (activeSession) {
    const bits = [profile?.real_name?.trim(), profile?.student_no?.trim()].filter(Boolean);
    status(bits.length > 0 ? `已登录 · ${bits.join(' · ')}` : '已登录');
  }
  void refreshIdentityBanner(activeSession);
});

bind();
void restoreAuth().catch((error) => {
  status(`登录状态检查失败:${errorMessage(error, '请检查网络')}`, 'error');
  render(null);
});
