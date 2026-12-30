import type { RangingSummary } from './health-ranging-types.ts';

/**
 * 靠近解闭锁的判距状态机（纯逻辑，不碰蓝牙/网络，便于单测）。
 *
 * 设备侧只负责按周期回传车端 RSSI（dBm，越接近 0 越近）；本模块把连续样本喂进来，
 * 用「单一阈值 + 停留时间」决定一次动作：
 * - 未解锁 → 近到 `nearRssi` 以上且持续 `enterMs` → 触发 unlock；
 * - 已解锁 → 弱于同一个 `nearRssi` 以下且持续 `leaveMs` → 触发 lock。
 *
 * 两侧共用一个阈值（2026-11-26 起，此前是解锁/闭锁两个值加滞回带）：用户的期望只有
 * 一个——「站在这个位置就该解锁」；闭锁是它的反面，不需要再单独标定一个数。抖动由
 * 停留时间与窗口计数挡住，不靠滞回带。离开的 `leaveMs` 故意比进入长，用来挡住
 * 「只是路过车尾一下」就误闭锁。用户明确选择不查车锁状态、无条件解/闭锁，所以这里
 * 只在「状态真的翻转」时才产生一次动作，避免同一侧连续采样反复解/锁。
 */
export type ProximityAction = 'unlock' | 'lock';

/**
 * 达标轮数的统计窗口（轮）。
 *
 * 取 10：扫描约 1.5 s 一轮，10 轮 ≈ 15 s，足以覆盖 `leaveMs`（5 s）的时间跨度，
 * 同时短到不会把"几分钟前路过时的一个强值"算进来。
 */
const SAMPLE_WINDOW = 10;

export interface ProximityConfig {
  /**
   * 唯一的判距阈值（dBm）。
   *
   * 比它强 = 在附近（解锁方向），比它弱 = 在远处（闭锁方向）。两侧共用同一个值：
   * 用户只表达「站到这里就该解锁」，闭锁是它的反面，不需要第二个数。
   */
  nearRssi: number;
  /** 进入需要持续满足的时长（ms）。 */
  enterMs: number;
  /** 离开需要持续满足的时长（ms），通常比 enterMs 长以挡路过。 */
  leaveMs: number;
  /**
   * 进入前必须连续拿到够强的样本数。`null` 只表示"这一轮没扫到"，**不清零**进度。
   * 2026-11-12：车与人都不动，但 5 s 窗口会间歇漏扫，RSSI 在 -82 与 -96 间来回跳，
   * 原实现据此反复判进/判出，几分钟内解锁锁定来回切。
   */
  enterSamples: number;
  /** 离开前必须连续拿到够弱的样本数；单个偶发的弱样本不能当"车走了"。 */
  leaveSamples: number;
  /**
   * 采信这一轮读数所允许的最大漏扫率（0~1，默认 0.4）。
   *
   * 超过就说明最近几轮大半没扫到车，此时的强读数多半是幸存者偏差抬起来的
   * （见 MISS_RATE_WINDOW）。设为 1 可关掉该判据。
   */
  maxMissRate?: number;
  /**
   * 解锁状态下连续收不到读数多久，直接判定人已离开并闭锁（ms）。
   *
   * 这是阈值闭锁覆盖不到的兜底：人快步走远，RSSI 掉到闭锁线以下后要凑满
   * `leaveMs`（5 s）；但若他在 5 s 内走出蓝牙范围，链路断开、转扫描、扫不到车，
   * 那 5 s 永远凑不满，车就一直不锁。设 0 关闭该判据。
   */
  missingLockMs?: number;
  /**
   * 一次动作最终失败后，同一方向动作的冷却时间（ms）。
   *
   * 防止车不可达/认证持续失败时「失败 → 回滚 → 完整重试链 + 云端兜底 → 再失败」
   * 的无休止循环。冷却期内同向动作不再触发；真实信号仍参与校准。默认 30 s。
   */
  actionRetryCooldownMs?: number;
}

export const DEFAULT_PROXIMITY_CONFIG: ProximityConfig = {
  // 官方按「主驾门 1 米」校准，具体数值要在车边标定。这组默认来自 2026-11-12
  // 真车手机近处的实测：人离车约数米时车端广播 RSSI 落在 -83…-90 dBm，所以
  // -80 作「进入」会把近在眼前也判成远。先取宽松的一组，等车边标定再收紧。
  // 2026-11-12 用户实走标定（656 轮真实样本离线回放）：
  //   门边静置 7 分钟均值 -72.6、5 米 -79、30 米 -73.8。
  // 30 米读数反而比 5 米强，原记录归因为「多径反射」。2026-11-19 复核推翻了这个归因：
  // 把同一份数据按漏扫率分桶，漏扫越少读数越强（0-20% → -69.1，40-60% → -76.0，
  // 60-80% → -78.3）。30 米段漏扫只有 28.9%，而门边高达 48.9%——远端只有强包能到达，
  // 弱包全丢，读数被幸存者偏差抬高。真正机制是**广播采样的选择偏差**，不是多径。
  // 这也是「持连接读 RSSI」优于广播的实证依据：连接态 100/100 采样零缺失，无此偏差。
  // 单一阈值取 -75：这是 2026-11-15 用 23127 轮真车数据回放的折中值——比 -70 更严
  // （否则二楼 -84 那种场景也在"近"的一侧），比 -88 更松（否则门边就判成远）。
  // 实际值以用户就地标定为准，这里只是没标定时的占位。
  nearRssi: -75,
  // 用户 2026-11-12 选定：检测延迟压到 4.5 s。窗口 1.5 s × (3-1) + 1.5 s 停留 = 4.5 s。
  // 停留时间必须与窗口一起缩，否则单靠窗口只把 13 s 降到 10.5 s。
  enterMs: 1500,
  // 离开确认时长：2026-12-20 由 8 s 缩短到 5 s（owner 拍板的「附加 A」）。1.5 s 探针节拍下，
  // 跌破 nearRssi 后需连续 5 个弱样本（4 个间隔 ≈ 6.0 s），加上首次弱样本的 0~1.5 s ≈ 6~7 s 触发锁车。
  // 仍保留 leaveSamples（3）与 SAMPLE_WINDOW 的多档防抖，单点毛刺不会误锁。
  leaveMs: 5000,
  // 连续 3 轮同向才算数：静态实测里 -82 与 -96 会交替出现，
  // 要求连续同向是唯一能把"抖动"和"真的靠近/离开"分开的判据。
  enterSamples: 3,
  leaveSamples: 3,
  // 见 MISS_RATE_WINDOW 的注释：漏扫超过四成就把这一轮读数视为不可采信。
  maxMissRate: 0.4,
  // 失联兜底：连续 6 轮（约 9 s）收不到读数就判离开。
  // 取 9 s 明显长于 leaveMs 的 5 s：正常走远应先由阈值在 5 s 触发，这条只在
  // "阈值还没来得及凑满就断链"时接管，不应比阈值路径更早误判。
  missingLockMs: 9000,
  // 动作最终失败后的同向冷却：避免一次失败回滚后立刻再次触发同一动作，
  // 尤其是在地下车库/手机离线时 BLE 与云端都不可达的场景。
  actionRetryCooldownMs: 30_000,
};

/**
 * 漏扫率置信度：最近若干轮里「没扫到」的占比超过阈值，就当这一轮读数不可采信。
 *
 * 依据（2026-11-19 复核 2026-11-12 的 656 轮数据）：漏扫 0-20% 的窗口中位读数
 * -69.1，40-60% 为 -76.0，60-80% 为 -78.3。同一份数据里 30 米段漏扫仅 28.9%、
 * 门边 48.9%，于是 30 米的中位数反而比 5 米还强。远端只有强包能到达、弱包全部丢失，
 * 剩下的样本是被抬高的幸存者——**读数强不等于离得近**。
 *
 * 所以：漏扫多的窗口里，无论读数多强都不推进解锁；漏扫少的窗口才采信。
 * 取 40% 是因为实测中 20-40% 档的中位读数（-74.9）仍与模型吻合，超过就明显偏强。
 */
const MISS_RATE_WINDOW = 10;

/**
 * 把一条 RSSI 时间序列折算成动作序列（测试与离线回放用）。
 *
 * 它只是 `ProximityTracker` 的薄驱动：判距逻辑只有一份实现，否则测试测的会是
 * 一段复制品，生产路径改坏了也照样全绿。
 */
export function evaluateProximity(
  samples: ReadonlyArray<{ t: number; rssi: number | null }>,
  config: ProximityConfig,
): ProximityAction[] {
  const tracker = new ProximityTracker(config);
  const actions: ProximityAction[] = [];
  for (const s of samples) {
    const action = tracker.push(s.t, s.rssi);
    if (action) actions.push(action);
  }
  return actions;
}

/**
 * 有状态的在线判距器：每来一条样本返回本条样本是否触发了动作（至多一个）。
 * 引擎侧用它，这样不必自己维护样本窗口。
 */
export class ProximityTracker {
  /**
   * 车辆当前是否已解锁（= 人大概在附近）。
   *
   * 由车辆真实锁状态驱动（见 calibrate），不再由本地"判断成功与否"写入。
   * 原字段叫 nearby，但那会误导：它实际表达的是车锁状态，而"人在附近"是
   * 另一个概念（例如人在车里、车锁着时两者不同）。改名后调用方按事实理解。
   */
  private unlocked = false;
  private readonly config: ProximityConfig;
  /**
   * 最近 `SAMPLE_WINDOW` 轮里「达标」的时间戳与样本数。
   *
   * 为什么不是"连续 N 轮"：2026-11-15 实测走近年，20:51:13 起是
   * -76 → -88 → -75，一个 -88 就把连续计数清零，整段走完一次也没触发。
   * 真实多径信号里强弱交替是常态，要求严格连续等于把触发交给运气
   * （同一形态 12:41 走远凑够了、20:51 走近没凑够，纯属偶然）。
   * 现在只统计"窗口内够强的有几轮"，夹一两个弱值不影响。
   */
  private nearTimes: number[] = [];
  private farTimes: number[] = [];
  /**
   * 最近若干轮的「扫到/没扫到」记录，用于算漏扫率。
   *
   * 只记最近 MISS_RATE_WINDOW 轮：漏扫率必须跟着时间滑动。若把整段历史都算进来，
   * 一次长时间的空窗（刚起扫、车还没广播）会把后面的可靠样本永久拖成"不可信"，
   * 表现为功能再也不触发。
   */
  private recentMisses: boolean[] = [];
  /** 连续收不到读数的起点时刻；null 表示最近一轮有读数。 */
  private missingSince: number | null = null;
  /** 最近一次最终失败的动作与时刻；同向动作在冷却期内不触发。 */
  private failedAction: { action: ProximityAction; at: number } | null = null;
  /** lock 因连续 null 放弃后暂停 missingLockMs，直到出现真实非 null RSSI。 */
  private missingLockSuspended = false;

  constructor(config: ProximityConfig = DEFAULT_PROXIMITY_CONFIG) {
    this.config = config;
  }

  /**
   * 用当前信号**直接确立**远近状态，不产生动作。
   *
   * 扫描是间歇运行的（前台停、退后台起、抑制解除后起）。每次新起扫描时判距器都
   * 假定"人不在附近"，于是第一眼看到的就是车旁强信号——它会把"人本来就在车边"
   * 误判成"刚刚走近"，立刻发一次解锁。2026-11-15 实测：手动解锁后退出 App，
   * 扫描启动 4 秒就补发了一次解锁（rssi=-35）。
   * 播种后这种"起扫瞬间贴脸"只被记为"已经近"，不会再触发解锁。
   */
  /**
   * 用车辆真实锁状态校准「是否在附近」。
   *
   * 每轮扫描前调用。锁着 = 人不在附近、开着 = 人在附近；拿不到状态时维持原值
   * （不能默认成"不在附近"，那会让已解锁的车永远不再闭锁）。
   *
   * 这同时治了两个问题：① 动作失败后 nearby 停在错值导致再也不触发；
   * ② 长时间运行后本地判断与车辆真实状态漂移。
   */
  calibrate(locked: boolean | null): void {
    const next = unlockedFromLockState({ locked });
    if (next === null) return;
    if (next === this.unlocked) return;
    this.unlocked = next;
    this.nearTimes = [];
    this.farTimes = [];
    // 真实状态发生翻转 = 新证据，失败冷却与失联暂停都应以真值为准解除；
    // 状态未变时不解除，避免每次采样都把冷却刷新掉。
    this.failedAction = null;
    this.missingLockSuspended = false;
    // 判据真正的来源是车辆锁状态时，漏扫率不再是"环境刚切换"的证据，清掉。
    this.recentMisses = [];
  }

  seed(rssi: number | null): void {
    if (rssi === null) return;
    this.unlocked = rssi >= this.config.nearRssi;
    this.nearTimes = [];
    this.farTimes = [];
    this.failedAction = null;
    this.missingLockSuspended = false;
    // 播种代表"判距环境刚切换"（新起扫描/新进连接态），上一段环境的漏扫历史对新环境
    // 不成立，必须一并清掉，否则新环境开头几轮都会被旧漏扫率挡掉。
    this.recentMisses = [];
  }

  /**
   * 清空漏扫窗口。
   *
   * 扫描态多数轮次扫不到车（人不在附近，实测一天 26813 轮里 26687 轮为空），
   * 这些 null 会把漏扫率推到接近 1。切到连接态后窗口若沿用，前 10 轮里仍是大半 null，
   * 漏扫率 >0.4 一直挡着解锁，直到干净的连接态样本把它稀释下来——2026-11-20 实测这就是
   * "标定 -93 却要等到 -61（走到门口）才解锁"、白等约 10 秒的根因。
   * 刻意不用按条数自然淘汰来收敛：那需要 10 轮，等于固定延迟 15 秒。
   */
  resetMisses(): void {
    this.recentMisses = [];
  }

  /**
   * 清空"靠近"进度，不改解锁状态。
   *
   * 车内强信号兜底（isInCarLockedConfirmation）命中时调用：此时既不该累积靠近样本
   * （否则信号一直很强，一旦兜底短暂失效就立刻满足解锁），也不该整体 calibrate（车锁
   * 没变、不需要翻状态）。只把 nearTimes 清掉即可。
   */
  dismissApproach(): void {
    this.nearTimes = [];
  }

  /**
   * 一次解/闭锁动作最终失败后，把判距器状态回滚到「动作发生前」。
   *
   * `push` 在返回 'unlock'/'lock' 前就已经翻转了 `unlocked`，而动作是异步执行的：
   * 失败时若不回滚，状态会停在「已经解锁/已经闭锁」的反面，后续再靠近/再走远都
   * 不再触发。原先靠下一轮 `calibrate(effectiveLocked)` 拿真实车锁状态纠正，但后台
   * MQTT 断开/Doze 断网时车锁缓存超过 90 s 就返回 null，`calibrate` 只能维持原值，
   * 于是功能从此静默失效。
   *
   * 回滚方向与动作相反：解锁失败 → 回到未解锁（下一次靠近可重新触发解锁）；
   * 闭锁失败 → 回到已解锁（下一次走远可重新触发闭锁）。
   */
  markActionFailed(action: ProximityAction, at: number = Date.now()): void {
    this.unlocked = action === 'lock';
    this.nearTimes = [];
    this.farTimes = [];
    this.missingSince = null;
    // 同向冷却：否则车不可达时 rollback 会立刻再触发同一动作，形成
    // 「4 次 BLE + 4 次云端兜底」的无限循环。
    this.failedAction = { action, at };
    // 连续 null 场景下 lock 失败后不重新武装 missingLockMs：地下车库/离线时
    // 没有任何新证据表明「人离开了」，只能等真实 RSSI 或真值锁状态。
    // unlock 失败则解除这个暂停：方向已经变了，旧的 lock 失联证据不再适用。
    this.missingLockSuspended = action === 'lock';
  }

  /** 同向动作是否仍在失败冷却期。 */
  private actionCooling(action: ProximityAction, t: number): boolean {
    const failed = this.failedAction;
    if (!failed || failed.action !== action) return false;
    const cooldown = this.config.actionRetryCooldownMs
      ?? DEFAULT_PROXIMITY_CONFIG.actionRetryCooldownMs
      ?? 30_000;
    return t - failed.at < cooldown;
  }

  /** 喂一条样本；返回本条触发的动作，没有则 undefined。 */
  push(t: number, rssi: number | null): ProximityAction | undefined {
    // 漏扫一轮不代表远近变化：既不算"靠近"，也**不**算"离开"。原实现把 null 当
    // isFar，于是一次没扫到就推进离开计时，静态时反复误锁（2026-11-12 故障）。
    // 进度与时间窗都保持不动，等下一轮有值再说。
    // 但要记进漏扫窗口：漏扫率高时后续的强读数不可采信（见 MISS_RATE_WINDOW）。
    this.recentMisses.push(rssi === null);
    if (this.recentMisses.length > MISS_RATE_WINDOW) this.recentMisses.shift();
    if (rssi === null) {
      // 失联兜底：解锁状态下连续收不到读数够久，判人已离开并闭锁。
      // 只对"已解锁"生效——没解锁时收不到信号本来就该什么都不做。
      const limit = this.config.missingLockMs ?? 0;
      if (this.unlocked && limit > 0 && !this.missingLockSuspended) {
        if (this.missingSince === null) this.missingSince = t;
        if (t - this.missingSince >= limit) {
          // 同向冷却期内不因连续 null 再次发锁；保留 unlocked=true 等真实信号。
          if (this.actionCooling('lock', t)) return undefined;
          this.unlocked = false;
          this.missingSince = null;
          this.missingLockSuspended = false;
          this.farTimes = [];
          this.nearTimes = [];
          return 'lock';
        }
      }
      return undefined;
    }
    // 重新收到读数：失联计时清零；连续 null 的暂停也随之解除（已获得真实证据）。
    this.missingSince = null;
    this.missingLockSuspended = false;

    // 漏扫太多时**只挡解锁，不挡闭锁**。
    //
    // 为什么不对称：漏扫率高说明车在远端（实测人走远时漏扫 70-90%）。此时
    // ① 偶尔到达的强包会被幸存者偏差抬高，据此解锁就是"人在 30 米外车开了"，
    //    属安全事故，必须挡；
    // ② 闭锁本就该在"远"时触发，用漏扫率挡它等于让车永远不锁——2026-11-19 拿
    //    656 轮真实走位数据回放，闭锁从 1 次直接变成 0 次，正是这个后果。
    // 所以这条判据只作用在解锁侧。
    if (!this.unlocked && this.missRateTooHigh()) return undefined;

    if (!this.unlocked) {
      // 弱值只是不计数，不再把已有进度清零。
      if (rssi < this.config.nearRssi) { this.nearTimes = []; return undefined; }
      this.nearTimes.push(t);
      if (this.nearTimes.length > SAMPLE_WINDOW) this.nearTimes.shift();
      if (this.nearTimes.length < this.config.enterSamples) return undefined;
      if (t - this.nearTimes[0] < this.config.enterMs) return undefined;
      if (this.actionCooling('unlock', t)) return undefined;
      this.unlocked = true;
      this.missingLockSuspended = false;
      this.nearTimes = [];
      this.farTimes = [];
      return 'unlock';
    }

    // 与解锁侧共用同一个阈值。边界必须两侧一致：解锁侧用 `rssi < near` 判"不近"，
    // 所以这里要严格弱于才算"远"，否则恰好等于阈值时两侧会给出相反结论。
    if (rssi >= this.config.nearRssi) { this.farTimes = []; return undefined; }
    this.farTimes.push(t);
    if (this.farTimes.length > SAMPLE_WINDOW) this.farTimes.shift();
    if (this.farTimes.length < this.config.leaveSamples) return undefined;
    if (t - this.farTimes[0] < this.config.leaveMs) return undefined;
    if (this.actionCooling('lock', t)) return undefined;
    this.unlocked = false;
    this.missingLockSuspended = false;
    this.farTimes = [];
    this.nearTimes = [];
    return 'lock';
  }

  /** 车辆是否已解锁（= 人在附近）。取代原 isNearby，含义按事实命名。 */
  get isUnlocked(): boolean { return this.unlocked; }

  /** 最近窗口的漏扫率是否已高到不能采信读数。窗口未满时按已有样本算。 */
  private missRateTooHigh(): boolean {
    const limit = this.config.maxMissRate ?? DEFAULT_PROXIMITY_CONFIG.maxMissRate ?? 0.4;
    if (limit >= 1) return false;
    if (this.recentMisses.length === 0) return false;
    const misses = this.recentMisses.filter(Boolean).length;
    return misses / this.recentMisses.length > limit;
  }
}

/**
 * 按「车辆距离」给扫描分成本档。
 *
 * 目标不是提高判距精度，而是**把耗电花在该花的地方**：明显不需要解闭锁的场景
 * （车在几公里外）连扫描都不必开；而一旦进入可疑范围，就正常扫描，此时多耗电
 * 是可接受的——总比"人在车前却解不开"强。
 *
 * 为什么只用距离做粗筛、不拿它判近场：手机侧定位在地库基本不可用、室外 WiFi 定位
 * 误差也有 30-100 m，而真正要判的是 3-5 m。所以它只能回答"绝对不可能在附近"，
 * 不能回答"是否已经足够近"。近场判断仍归 RSSI。
 *
 * `distanceMeters` 为 null（没权限/取不到坐标）时返回 normal：缺数据最坏只是白耗电，
 * 而据此停掉扫描会让功能整体失效，两者代价不对等。
 */
/**
 * 车辆行驶时的解锁门控。
 *
 * 车在动时人不可能站在车旁等解锁，此时 RSSI 再强也不该开锁——这是**语义判断**，
 * 不依赖信号质量，因此不受多径、漏扫、坐标系任何问题影响，是本模块里最可靠的一条判据。
 *
 * 关于 `speed` 的单位：字段是字符串、实测为 `"0.000000"`，单位未证实（显示层按
 * km/h 渲染但没有独立证据）。不过「大于 0 即在动」与单位无关：任何单位下 0 都是静止，
 * 所以这里只判正负，不解读量纲。
 *
 * 拿不到车速（null）时放行：误放行最坏是多解一次锁，误挡则是人在车前解不开，
 * 两者代价不对等。
 */
/**
 * 用车辆真实锁状态推导「人是否在附近」。
 *
 * 取代原来纯本地的 nearby 记忆。原实现只有"自己判断解锁成功"才置 true、
 * "自己判断闭锁成功"才置 false，于是动作失败时它会停在错值上：解锁三次失败就
 * 永远不再解锁、闭锁三次失败就永远不再闭锁（2026-11-12 真车实测过后者）。
 *
 * 改用真实锁状态后四种场景全部自洽：
 * - 走远自动闭锁成功 → 锁着 → 不在附近 → 之后走近能解锁
 * - 走近自动解锁成功 → 开着 → 在附近 → 之后走远能闭锁
 * - 手动锁车走人     → 锁着 → 不在附近
 * - 开门下车         → 开着 → 在附近 → 之后走远能闭锁
 *
 * 「人在车里且车锁着」不需要特殊处理：要下车必须从里面开门，一开门车就解锁了。
 *
 * 返回 null 表示拿不到车锁状态，调用方应维持原值——不能默认成"不在附近"，
 * 那会让已解锁的车永远不再闭锁。
 */
export function unlockedFromLockState(input: { locked: boolean | null }): boolean | null {
  if (input.locked === null) return null;
  return !input.locked;
}

/** 行驶状态的保质期。超过即视为「不知道」，门控退回放行。 */
/**
 * 要不要把这一轮 RSSI 明细写进日志。
 *
 * 关键事件（触发、建连、抑制、失败）一直记；每轮 1.5 s 的读数明细只在开关打开时记。
 * 不这样分开，日志几分钟就滚满 8 MB 上限，把真正要查的那几行冲掉。
 */
export function shouldLogSample(input: { verbose: boolean }): boolean {
  return input.verbose;
}

/** 建连失败后的最小重试间隔。 */
export const LINK_RETRY_BACKOFF_MS = 5_000;

/**
 * 建连失败后要不要立刻再试。
 *
 * "扫到车就建连"在建连失败时会退回扫描，而扫描马上又会扫到车、再次尝试建连。
 * 车端拒绝连接时（例如唯一连接槽被官方 App 占着）这会变成"扫描→失败→扫描→失败"
 * 的快速循环，很耗电。失败后至少等 5 秒——比 ble-link 内部的重连退避更长，
 * 确保不会出现两套退避互相叠加的高频重试。
 */
export function decideLinkAttempt(input: {
  /** 上一次建连失败的时刻；null 表示还没失败过。 */
  lastFailureAtMs: number | null;
  nowMs: number;
}): 'retry' | 'wait' {
  if (input.lastFailureAtMs === null) return 'retry';
  return input.nowMs - input.lastFailureAtMs >= LINK_RETRY_BACKOFF_MS ? 'retry' : 'wait';
}

export const MOVING_STATE_TTL_MS = 30_000;

/**
 * 驾驶位状态的保质期。比车速长：上下车是低频事件，且这个字段只在状态变化时推送。
 */
export const SEAT_STATE_TTL_MS = 60_000;

/**
 * 驻车档（P 档）的 `instant.drive.shift_state` 枚举值。
 * 跨 3 周 21692 条实车日志核验：1=D、3=R、4=P。
 */
export const SHIFT_STATE_PARK = 4;

/**
 * 解锁门控：车在动、不在 P 档、或人正坐在驾驶位上，都不自动解锁。
 *
 * 后两者治的是等红灯与车内刚挂档时的误解锁：
 * - 2026-11-23 实测等红灯：车停下时车速归零（`v=1 → v=0`），行车落锁让车锁变「已锁」，
 *   人在车内信号极强（-50 dBm），用 `driver_seat_state` 区分人与走近；
 * - 2026-12-03 22:45:43 实测：车已挂 D 档（`shift=1`），旧快照却把 `speed=0` 与
 *   `driver_seat=0` 推回来并撑破了 10 s 翻转窗。非 P 档下绝不该自动解锁。
 *
 * 拿不到状态（null）或已过期时**不拦**：最坏回到未加该门控的行为，
 * 而不能因为缺数据让真正走近的人解不开锁。
 */
export function decideUnlockGate(input: {
  moving: boolean | null;
  /** 这条状态是多久以前收到的（ms）。省略表示未提供，按新鲜处理。 */
  ageMs?: number;
  /** 驾驶位是否有人（driver_seat_state === 1）。null/省略表示不知道。 */
  driverSeated?: boolean | null;
  /** 驾驶位状态的年龄（ms）。 */
  seatAgeMs?: number;
  /** 车辆是否处于非 P 档（shift_state !== SHIFT_STATE_PARK）。null/省略表示不知道。 */
  notInPark?: boolean | null;
  /** 挡位状态的年龄（ms）。 */
  shiftAgeMs?: number;
}): 'allow' | 'block' {
  // 人在驾驶位上：无论车速如何都不该自动解锁——他要解锁会自己开门/按键。
  if (input.driverSeated === true) {
    const seatFresh = typeof input.seatAgeMs !== 'number' || input.seatAgeMs <= SEAT_STATE_TTL_MS;
    if (seatFresh) return 'block';
  }
  // 非 P 档（D/R/N）：挂着行车挡位时绝不自动解锁，哪怕车速归零且座椅被旧快照覆盖。
  if (input.notInPark === true) {
    const shiftFresh = typeof input.shiftAgeMs !== 'number' || input.shiftAgeMs <= MOVING_STATE_TTL_MS;
    if (shiftFresh) return 'block';
  }
  if (input.moving !== true) return 'allow';
  // 过期保护：MQTT 只在状态变化时推送（实测静止车辆 60 秒零推送）。若车停下后
  // 没有新的 speed=0，缓存会一直停在"在动"，门控就永久挡住解锁——人站在车边
  // 解不开锁。过期即当"不知道"，退回放行，最坏只是回到未加门控时的行为。
  if (typeof input.ageMs === 'number' && input.ageMs > MOVING_STATE_TTL_MS) return 'allow';
  return 'block';
}

/**
 * 闭锁门控：与解锁同样受行驶状态约束。
 *
 * 车在动时人不可能在车旁，此时闭锁与解锁一样都是基于不可靠信息的误动作。
 * 具体场景：车开走时蓝牙本来就在快速变弱，很容易被误判成"人走远了"而发闭锁，
 * 但人根本没走、是车走了——这时锁车没有意义，还可能打断正在进行的其他车控。
 *
 * 过期规则与解锁一致：状态超过 TTL 未更新即视为不知道，放行。
 */
export function decideLockGate(input: { moving: boolean | null; ageMs?: number }): 'allow' | 'block' {
  // 刻意不传驾驶位状态：坐在车里也可能需要闭锁（例如人在车内等人、手动落锁），
  // 而"人在驾驶位就不锁车"没有对应的真实需求。
  return decideUnlockGate(input);
}

/**
 * 采集模式下是否允许派发解闭锁动作（纯逻辑门禁）。
 *
 * 「二代只测距采集」恒不派发任何自动解闭锁动作；这是零发令隔离的第二重门禁，
 * 与 `executeV2` 入口守卫互为纵深防御，且不依赖 RN 即可在 Node 单测断言。
 */
export function shouldDispatchProximityAction(input: { collectorOnly: boolean }): boolean {
  return !input.collectorOnly;
}

/** 测距摘要直方图桶界（8 桶）：桶 i 覆盖 `[edge_i, edge_{i+1})`，末桶 >= -40，低于 -100 归首桶。 */
export const RANGING_HIST_EDGES: readonly number[] = [-100, -90, -80, -75, -70, -60, -50, -40];
/** 趋势统计窗口：只看最近 N 个有效样本。 */
export const RANGING_TREND_WINDOW = 6;
/** 趋势判定死区（dB）：前后半窗均值差在 ±3 dB 内视为持平。 */
export const RANGING_TREND_DEADBAND_DB = 3;
/** 无有效样本时 p50/p90 的占位值（整数 dBm）。 */
export const RANGING_EMPTY_PERCENTILE = -127;

function rangingHistIndex(rssi: number): number {
  if (rssi < RANGING_HIST_EDGES[0]) return 0;
  for (let i = 0; i < RANGING_HIST_EDGES.length - 1; i += 1) {
    if (rssi < RANGING_HIST_EDGES[i + 1]) return i;
  }
  return RANGING_HIST_EDGES.length - 1;
}

function rangingPercentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return RANGING_EMPTY_PERCENTILE;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1));
  return Math.round(sorted[idx]);
}

/**
 * 把一轮轮广播 RSSI（null=整轮漏扫）聚合为紧凑 `RangingSummary`。
 *
 * 纯函数、纯聚合数值：不接收也不产出 MAC/VIN/坐标/单条样本时间戳。
 * 分位用最近秩（升序排序后取 `ceil(p*n)-1`）；trend 取最近 6 个有效样本前后半窗均值差。
 */
export function summarizeRangingRounds(input: {
  rounds: ReadonlyArray<number | null>;
  at?: number;
  nearRssi?: number;
}): RangingSummary {
  const rounds = input.rounds;
  const valid: number[] = [];
  for (const r of rounds) {
    if (typeof r === 'number' && Number.isFinite(r)) valid.push(r);
  }
  const hist = new Array<number>(RANGING_HIST_EDGES.length).fill(0);
  for (const r of valid) hist[rangingHistIndex(r)] += 1;
  const sorted = [...valid].sort((a, b) => a - b);
  const nearRssi = input.nearRssi ?? DEFAULT_PROXIMITY_CONFIG.nearRssi;
  const nearHits = valid.reduce((acc, r) => acc + (r >= nearRssi ? 1 : 0), 0);
  const recent = valid.slice(-RANGING_TREND_WINDOW);
  let trend: -1 | 0 | 1 = 0;
  if (recent.length >= 2) {
    const mid = Math.floor(recent.length / 2);
    const earlier = recent.slice(0, mid);
    const later = recent.slice(mid);
    const avg = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
    const delta = avg(later) - avg(earlier);
    if (delta >= RANGING_TREND_DEADBAND_DB) trend = 1;
    else if (delta <= -RANGING_TREND_DEADBAND_DB) trend = -1;
  }
  return {
    at: input.at ?? Date.now(),
    win: rounds.length,
    n: valid.length,
    miss: rounds.length - valid.length,
    hist,
    p50: rangingPercentile(sorted, 0.5),
    p90: rangingPercentile(sorted, 0.9),
    trend,
    nearHits,
    farHits: valid.length - nearHits,
  };
}


/**
 * 开关与扫描的联立决策：算清楚「这次调用到底该不该新起一轮扫描」。
 *
 * 单独抽出来是因为这里曾经出过一个真故障：原来的判据是「开关状态没变就返回」，
 * 但开关可能先于车辆物料就绪被拨开（`prepareV2` 之后才补拉起），也可能来自冷启动
 * 恢复——这两种情况下开关已经是「开」而扫描根本没跑，被早退挡掉，功能静默失效。
 * 判据只能是「扫描当前有没有真的在跑」。
 */
export function decideScanAction(input: {
  enabled: boolean;
  scanRunning: boolean;
  hasTarget: boolean;
  /**
   * App 是否在前台。
   *
   * **不再用它拦扫描**。旧实现在前台一律不扫，依据是"前台持连接、后台扫描"的
   * 粗粒度互斥（2026-11-12 实测：持有 GATT 连接时扫描 20 轮 results=0，车端
   * 在已有连接时不广播）。2026-11-19 起判距改成两态自动切换——扫描态扫到车就进
   * 连接态、链路掉线退回扫描态——前后台不再是决定因素。继续按前台拦截会让
   * 前台永远起不了扫，也就永远进不了连接态，功能在前台静默失效。
   *
   * 保留这个字段只为兼容既有调用点与测试，语义上不再参与判定。
   */
  foreground: boolean;
  /** 当前是否已持有链路。连接与扫描互斥（争同一个控制器），连着就不该再扫。 */
  linkConnected?: boolean;
}): 'stop' | 'start' | 'none' {
  if (!input.enabled) return input.scanRunning ? 'stop' : 'none';
  if (input.linkConnected) return input.scanRunning ? 'stop' : 'none';
  if (!input.hasTarget) return 'none';
  return input.scanRunning ? 'none' : 'start';
}

/**
 * 执行一次解/闭锁动作期间，扫描必须让位。
 *
 * 2026-11-12 真车实测：判距扫描在跑时发起 GATT 建连，直接吃 `133`
 * (GATT_CONN_FAIL_ESTABLISH)，原生层三次重试都落在同一窗口内失败；两者共用
 * 同一个控制器。动作发完再恢复扫描，否则下一次靠近/离开就再也不会触发。
 */
export function decideScanDuringAction(input: {
  enabled: boolean;
  /** 兼容旧调用点；两态架构下前台无链路也必须恢复扫描。 */
  foreground: boolean;
  hasMac: boolean;
  /**
   * 动作结束后链路是否还持有。
   *
   * 两态架构下后台同样可能走连接态判距（扫到车就切连接），动作执行时链路本来就在，
   * 结束后也该继续用它判距。原判据「后台就恢复扫描」会在此处停掉连接态、改起扫描，
   * 而车端在已有连接时不广播——等于每次后台动作后都把判距打断一次。
   */
  linkHeld?: boolean;
}): 'resume' | 'stay-stopped' {
  if (!input.enabled || !input.hasMac) return 'stay-stopped';
  // 已持链路：动作后继续用连接态判距，不要切回扫描。
  if (input.linkHeld) return 'stay-stopped';
  // 无链路（动作后已断/临时连接已释放）：前后台都必须恢复扫描，否则功能会在页面
  // 停留前台或动作失败后静默失明几十秒。前后台不再是扫描互斥条件。
  return 'resume';
}

/**
 * 动作成功后的车锁状态沉降窗（ms）。
 *
 * 2026-11-27 22:17 实测：蓝牙解锁在 54.491 成功，但云端 MQTT 车锁状态推送滞后
 * 2.4 s（56.894 才推 lock=0），期间 54.022 到达了一条解锁前排队的旧 lock=1。
 * 下一轮直接拿它校准，会把刚置为已解锁的判距器立刻压回未解锁，3 秒后连解第二次。
 *
 * 沉降窗内，与刚成功动作相反的车锁读数按"不知道"处理；一旦收到与动作一致的真值
 * 就立刻结束沉降。超过 6 s 后只恢复信任**窗后**收到的相反状态；窗内收到的旧快照
 * 仍忽略，避免把动作前回执翻回来（2026-12-06 12:26 / 21:47）。
 */
export const LOCK_SETTLE_MS = 6_000;

/**
 * 车辆状态主动续期是否到期。
 *
 * `notBeforeMs` 用于动作成功后的静默期：此时发 st=19 会拿到动作前旧锁回执，
 * 而该回执还会开启 6 s IPUSH 窗口，挡掉车端真正的新推送（2026-12-06 12:26 / 21:47）。
 */
export function shouldRefreshVehicleState(input: {
  nowMs: number;
  refreshedAtMs: number;
  refreshIntervalMs: number;
  notBeforeMs?: number;
}): boolean {
  // 动作成功会作废上一份状态，静默期一到就应立刻续期一次，而不是再等满 30 s。
  if (input.notBeforeMs !== undefined && input.notBeforeMs > 0) {
    return input.nowMs >= input.notBeforeMs;
  }
  return input.nowMs - input.refreshedAtMs >= input.refreshIntervalMs;
}

export function resolveCalibrationLock(input: {
  vehicleLocked: { locked: boolean; at: number } | null;
  lastAction: { expectedLocked: boolean; at: number } | null;
  nowMs: number;
  lockTtlMs: number;
  settleMs?: number;
}): { locked: boolean | null; settled: boolean } {
  const settleMs = input.settleMs ?? LOCK_SETTLE_MS;
  const fresh = input.vehicleLocked !== null && input.nowMs - input.vehicleLocked.at <= input.lockTtlMs;
  const raw = fresh ? input.vehicleLocked!.locked : null;
  if (input.lastAction === null) {
    return { locked: raw, settled: false };
  }
  if (raw === null) {
    return { locked: null, settled: false };
  }
  if (raw === input.lastAction.expectedLocked) {
    return { locked: raw, settled: true };
  }
  // 与动作相反的读数：沉降窗内一律按"不知道"处理；窗过期后，只有确实在
  // 窗结束后才收到的快照才能作为新真值。动作成功后 0.4s 发起的 st=19 查询
  // 可能在 0.9s 返回动作前旧回执（2026-12-06 12:26 / 21:47），窗内快照不能
  // 在窗过期时被重新采纳，否则会把判距器翻回动作前状态并重复动作。
  if (input.nowMs - input.lastAction.at <= settleMs) {
    return { locked: null, settled: false };
  }
  const receivedAfterSettle = input.vehicleLocked !== null
    && input.vehicleLocked.at > input.lastAction.at + settleMs;
  return receivedAfterSettle
    ? { locked: raw, settled: true }
    : { locked: null, settled: false };
}

/**
 * 车内强信号兜底：车锁着、且信号强到几乎贴在一起时，否决自动解锁。
 *
 * 为什么需要它：等红灯误解锁的根治靠 `driver_seat_state`（见 decideUnlockGate），
 * 但那个字段只在变化时推送、且有 60 s 保质期；一旦续期拉取失败（MQTT 断开时
 * `readStatus` 直接返回 null、续期假成功），人体传感器一过期门控就失效——2026-11-29
 * 12:06:53 就是在「MQTT 12:06:02 断开、座椅状态 61.4 s 过期」时于车内自动解锁。
 *
 * 而**车锁状态**是更可靠的一条：要下车必须从里面开门，开门车就解锁了。所以
 * 「车锁着 + 人在车内极近（实测 -40~-50 dBm）」这个组合，与「人从外面走回车门」的
 * 「车锁着 + -75~-83 dBm」在信号上有清晰分界。用它兜底：人体传感器过期、但信号仍在
 * 车内强度且车还锁着时，不解锁，避免等红灯/车内等人时误开车门。
 *
 * 只用新鲜的锁状态（过期则无法判断，放行——宁可漏拦也不误开）。阈值取车内与正常
 * 靠近信号之间的安全带（-60：车内 -40~-50 命中，走近解锁 -75~-83 不命中）。
 */
export const IN_CAR_LOCKED_RSSI = -60;

/**
 * 离开车内需要连续多少帧弱信号才撤掉「车内落锁」闩锁。
 *
 * 车内 RSSI 会单帧波动（红灯停靠时 -62 dBm），单帧就清除会让防误解锁保护失效。
 * 取 3 帧（约 4.5 s）：足以过滤单帧抖动，又短于真实下车离开的耗时。
 */
export const IN_CAR_EXIT_FRAMES = 3;

/**
 * 座椅状态翻转之后的「不可信窗口」。
 *
 * 车端推送不是原子快照：同一次状态刷新可能先后推出两条互斥的 `driver_seat_state`
 * （2026-11-30 22:08:33.524 推 `driver_seat=1`，7 ms 后 22:08:33.531 又推 `0`），
 * 或在人坐进车里后补推一条查询前的旧快照（2026-12-02 20:55:42.255 推
 * `driver_seat=1 lock=0`，4.5 s 后 20:55:46.831 推 `driver_seat=0 lock=1`，
 * 5.5 s 后 20:55:52.356 推回 `driver_seat=1 lock=0`）。
 *
 * 关键约束：当旧快照同时把 `lock` 翻成 `1`、`driver_seat` 翻成 `0` 时，判距器
 * 被校准回未解锁，凑齐连续 3 帧（1.5 s/帧）首次触发解锁需要 **3.0–4.5 s**
 * （2026-12-02 实测 3.51 s）。旧值 2 s 在第 3 帧到达前就已经过期，导致
 * 20:55:51 仍在 -38 dBm 车内误解锁。
 *
 * 取 10 s：覆盖 3 帧触发窗口（含偶发漏扫）以及车端下一次真值推送（实测 5.5 s）；
 * 且该兜底只在「车锁着 + 车内极近（>= -60 dBm）」时触发，不会挡住正常的车外走近
 * （-75 ~ -83 dBm）。
 */
export const SEAT_FLIP_TRUST_MS = 10_000;

/**
 * 座椅值是否可作门控依据。不可信（未知 / 过期 / 刚翻转）一律 false，
 * 调用方据此退回「车锁着 + 车内强度信号」的兜底 veto，而不是放行解锁。
 */
export function seatStateTrusted(input: {
  known: boolean;
  /** 该值距今多久；null 表示没有时刻可用。 */
  ageMs: number | null;
  /** 距最近一次取值翻转多久；null 表示从未翻转。 */
  flipAgeMs: number | null;
  ttlMs?: number;
}): boolean {
  if (!input.known || input.ageMs === null) return false;
  if (input.ageMs > (input.ttlMs ?? SEAT_STATE_TTL_MS)) return false;
  if (input.flipAgeMs !== null && input.flipAgeMs <= SEAT_FLIP_TRUST_MS) return false;
  return true;
}

/**
 * 行驶状态翻转后的「不可信窗口」。
 *
 * 与座椅抖动同源、但后果更严重：车端会在一份真实行驶快照之后几十毫秒补推一条
 * **查询前的旧快照**。2026-12-01 21:29:30 实测：
 *
 *     21:29:30.382  speed=3.375  shift=1 igon=2 lock=0   ← 真值：在行驶
 *     21:29:30.450  speed=0.000  shift=4 igon=0 lock=1   ← 旧快照：停车态
 *     21:29:34.444  trigger unlock（翻转后 3.99 s）
 *     21:29:42.223  action=unlock ok                     ← 车以 17 km/h 在跑
 *
 * 门控只看「最后一条 + 保质期」，旧快照把 `vehicleMoving` 覆盖成"未动"就放行了。
 * 而行驶中误解锁比等红灯误解锁更危险：车正在动，开门会直接伤人。
 *
 * 窗口必须大于判距器凑齐 3 帧触发解锁的耗时（3.0–4.5 s，现场实测 3.99 s），
 * 同时短于正常停车后离车闭锁的耗时（`leaveMs = 5 s` 加上开门下车）。取 6 s：
 * 能拦住同源旧快照触发的第 3 帧解锁，又不会挡住正常离车闭锁。
 */
export const MOVING_FLIP_TRUST_MS = 6_000;

export function isInCarLockedConfirmation(input: {
  /** 车是否锁着；null 表示不知道。 */
  locked: boolean | null;
  /** 本轮 RSSI。 */
  rssi: number | null;
}): boolean {
  return input.locked === true && typeof input.rssi === 'number' && input.rssi >= IN_CAR_LOCKED_RSSI;
}

/**
 * 「查询前旧快照」把已下车的车态翻回「lock=1 且主驾有人」这种自相矛盾的帧。
 *
 * 2026-12-20 12:30:48–12:31:50 实测（P5，vin=bac90be4，阈值 -85 dBm）：人锁车离开、RSSI
 * 从 -51 掉到 -97，车端在 12:30:54、12:31:18 等时刻反复推出 lock=1/driver_seat=1 的查询前旧快照。
 * 判距器被 calibrate(true) 压回「已锁」并清空离开累积，累积反复被打断，直到 12:31:49
 * 才最终锁上（比首次跌破 -85 dBm 晚了 51.2 s）。
 *
 * 物理判据（必须同时成立，才不会误过滤真实锁车）：
 * - 候选值是 lock=1（lock=0 一律放行）；
 * - 判距器当前仍认为「车解锁/人在附近」（= 正在累积离开，车本该是开着的）；
 * - 本帧主驾「有人」而此前受信值是「没人」—— **0→1 倒退**：不下车开门就坐回主驾
 *   物理上不可能，只能是旧快照回放；
 * - RSSI 已不在车内强度（弱于 `inCarRssi`，默认 -60 dBm）：主驾真有人时手机在车内，
 *   信号不会这么弱，进一步佐证「主驾有人」是假的。
 *
 * 不误伤真实变更：
 * - 用户用 App/钥匙**主动远程锁车**：人已下车、`driver_seat` 仍是 0，不满足 0→1 倒退 → 照收；
 * - 用户**真实重新坐回主驾**：必先开门解锁（lock=0 帧先到），且落座时信号在车内强度 → 照收。
 */
export function isContradictoryStaleFrame(input: {
  incomingLocked: boolean | null;
  incomingSeated: boolean | null;
  /** 上一帧未被判为陈旧、可作基准的驾驶位状态。 */
  trustedSeated: boolean | null;
  trackerUnlocked: boolean;
  rssi: number | null;
  inCarRssi?: number;
}): boolean {
  if (input.incomingLocked !== true) return false;
  if (!input.trackerUnlocked) return false;
  if (input.incomingSeated !== true) return false;
  if (input.trustedSeated !== false) return false;
  const inCar = input.inCarRssi ?? IN_CAR_LOCKED_RSSI;
  // 仅当明确观测到「车内强度」信号时才放行（主驾真有人时手机在车内，信号不会弱）。
  // rssi===null（断链/漏扫）不能当作“可能在车内”而放行：人快步走远断链正靠失联闭锁时，
  // 旧快照会打断它；断链也不可能是车内信号。
  if (input.rssi !== null && input.rssi >= inCar) return false;
  return true;
}

/**
 * 判距层信任的「车锁 / 主驾座椅」快照（带车锁时间戳，供 resolveCalibrationLock 判保质期）。
 *
 * 与 App 直接塞进来的最新值分开维护：旧快照会把这两个值污染成「已锁+主驾有人」，
 * 若直接拿去 calibrate 就会打断离开累积。这里只采纳不矛盾的帧，矛盾帧维持上一条可信值。
 */
export interface TrustedSafetyState {
  locked: boolean | null;
  /** 采纳这条车锁值的时刻（ms）；locked 为 null 时无意义。 */
  lockedAt: number;
  seated: boolean | null;
}

export const INITIAL_TRUSTED_SAFETY_STATE: TrustedSafetyState = {
  locked: null,
  lockedAt: 0,
  seated: null,
};

/**
 * 把「本轮最新的车锁/座椅帧」（可能被旧快照污染）归约为可信状态。
 *
 * 命中 `isContradictoryStaleFrame` 时**整体丢弃这一帧**（保留上一条可信 lock/seated），
 * 从而：① 不让 lock=1 把判距器压回已锁；② 主驾座椅保持「没人」，下一帧旧快照再次
 * 触发 0→1 倒退判定，可挡住反复重放的旧快照（单纯靠翻转时刻做不到这点）。
 *
 * 纯函数，不碰时钟：`now` 由调用方传入，便于离线回放与单测。
 */
export function reduceSafetyState(
  prev: TrustedSafetyState,
  frame: { locked: boolean | null; seated: boolean | null; lockedAt?: number },
  ctx: { trackerUnlocked: boolean; rssi: number | null; now: number; inCarRssi?: number },
): { state: TrustedSafetyState; stale: boolean } {
  if (isContradictoryStaleFrame({
    incomingLocked: frame.locked,
    incomingSeated: frame.seated,
    trustedSeated: prev.seated,
    trackerUnlocked: ctx.trackerUnlocked,
    rssi: ctx.rssi,
    inCarRssi: ctx.inCarRssi,
  })) {
    return { state: prev, stale: true };
  }
  return {
    // lockedAt 沿用「状态帧收到的时刻」，不得换成每轮 now：否则 lock TTL 永不超时，
    // 一份停推很久的旧车锁会被永久当真值。陈旧帧维持 prev（不刷新 TTL）。
    state: { locked: frame.locked, lockedAt: frame.lockedAt ?? ctx.now, seated: frame.seated },
    stale: false,
  };
}

/**
 * 极弱信号下优先走云端锁车的门限（dBm）。
 *
 * 依据 2026-12-20 12:31:49 实测：`trigger lock rssi=-97` 后蓝牙建连+认证 1.665 s，最终
 * `GATT write failed: 133`，再转云端 0.7 s 才成功（`action=lock ok (cloud fallback)`）——
 * 极弱信号下蓝牙大概率写失败，白等 ~1.7 s。取 -90（低于 nearRssi 且落在实测失败区间
 * -88~-97 内）作门限：跌破它就优先云端，省掉这段蓝牙超时。
 */
export const CLOUD_FIRST_LOCK_RSSI = -90;

/**
 * 本次**闭锁**动作是否应在极弱信号下优先走云端（附加 B）。
 *
 * 只对 lock 生效；RSSI 未知（null）时返回 false，仍按既有蓝牙优先、失败再云端兜底。
 */
export function shouldPreferCloudLock(input: {
  action: ProximityAction;
  rssi: number | null;
  rssiThreshold?: number;
}): boolean {
  if (input.action !== 'lock') return false;
  if (typeof input.rssi !== 'number') return false;
  return input.rssi <= (input.rssiThreshold ?? CLOUD_FIRST_LOCK_RSSI);
}

/**
 * BLE 失败后是否还要再走一次云端兜底。
 *
 * 若本轮已作为「云端优先」试过云端（`cloudTriedThisRun`），就**不再重复发云端**，
 * 避免重复/乱序锁车；否则（普通强信号下 BLE 失败）照旧允许云端兜底。
 */
export function shouldRunCloudFallback(input: {
  action: ProximityAction;
  cloudAvailable: boolean;
  cloudTriedThisRun: boolean;
}): boolean {
  return input.action === 'lock' && input.cloudAvailable && !input.cloudTriedThisRun;
}

/**
 * 「人在车内时车落锁」闩锁状态（纯数据，避免 ble.ts 把转换规则藏在闭包里没法单测）。
 */
export interface InCarLockState {
  /** 是否确认过车处于未锁态（收到过 lock=0 或刚 unlock 成功）。 */
  confirmedUnlocked: boolean;
  /** 车在手机处于车内极近信号（>= IN_CAR_LOCKED_RSSI）时从解锁变为已锁；离车或重开锁前不自动解锁。 */
  lockedWhileInCar: boolean;
  /** 连续弱于车内阈值的帧数；用于过滤单帧 RSSI 抖动。 */
  weakExitFrames?: number;
}

export const INITIAL_IN_CAR_LOCK_STATE: InCarLockState = {
  confirmedUnlocked: false,
  lockedWhileInCar: false,
  weakExitFrames: 0,
};

/**
 * 推进「人在车内时车落锁」闩锁。
 *
 * 2026-12-03 22:45:43 实测：22:45:20 正常走近解锁后人上车落座，RSSI 连续 23 s 都在
 * -40~-59 dBm（始终在车内）；22:45:31 车端推来旧快照 `lock=1 driver_seat=0`，并持续推着
 * `driver_seat=0 lock=1` 长达 12.2 s，撑破了 10 s 座椅翻转窗导致车内二次解锁。
 *
 * 物理事实：若车从「已确认未锁」变「已锁」的那一刻，手机正处于车内极近信号（>= -60 dBm），
 * 人不可能在不先离开车内的前提下“从车外重新走近”：
 * - 置位：`effectiveLocked === true`、当前 `rssi >= -60 dBm`、且此前确认处于未锁态；
 * - 清除：① 车回到已解锁（`effectiveLocked === false`）；② 信号连续 `IN_CAR_EXIT_FRAMES`
 *   帧离开车内（`rssi === null` 或 `< -60 dBm`）。单帧波动不撤保护。
 *
 * 关键保护：未确认过解锁（如从车外快步走到已锁车门旁、或解锁失败重试）时 `confirmedUnlocked` 为 false，
 * 绝不会误置位挡住正常走近解锁。
 */
export function stepInCarLockState(
  state: InCarLockState,
  input: {
    /** 本轮解析出的有效车锁状态（resolveCalibrationLock 结果）；null 表示未知或沉降中。 */
    effectiveLocked: boolean | null;
    /** 本轮 RSSI；null 表示断链/未扫到。 */
    rssi: number | null;
  },
): InCarLockState {
  if (input.effectiveLocked === false) {
    return { confirmedUnlocked: true, lockedWhileInCar: false, weakExitFrames: 0 };
  }
  if (input.rssi === null || input.rssi < IN_CAR_LOCKED_RSSI) {
    if (!state.lockedWhileInCar) {
      return {
        confirmedUnlocked: input.effectiveLocked === true ? false : state.confirmedUnlocked,
        lockedWhileInCar: false,
        weakExitFrames: 0,
      };
    }
    const weakExitFrames = (state.weakExitFrames ?? 0) + 1;
    if (weakExitFrames < IN_CAR_EXIT_FRAMES) {
      return { ...state, weakExitFrames };
    }
    return {
      confirmedUnlocked: input.effectiveLocked === true ? false : state.confirmedUnlocked,
      lockedWhileInCar: false,
      weakExitFrames: 0,
    };
  }
  if (input.effectiveLocked === true) {
    return {
      confirmedUnlocked: false,
      lockedWhileInCar: state.lockedWhileInCar || state.confirmedUnlocked,
      weakExitFrames: 0,
    };
  }
  return { ...state, weakExitFrames: 0 };
}

/**
 * `prepareV2` 准备好车辆材质后，是否应当立刻调用 `holdLink` 预热常驻 BLE 连接。
 *
 * 2026-12-03 04:41 实测：凌晨手机在家连着 WiFi（已命中抑制），后台 token 续期后
 * `App.tsx` 调 `autoPrepareV2` → `prepareV2` 无条件 `holdLink`，导致连续吃 9 次 GATT 133、
 * 在 -95 dBm 边缘硬连上鉴权、6 秒后又被 WiFi 抑制释放（2026-12-02 10:47 同样发生）。
 *
 * 规则与 `setForeground` 保持一致：
 * - 命中抑制（WiFi/地点）：绝不主动建连；
 * - 靠近解闭锁开启时：连还是扫由两态机（`setProximityEnabled`）接管，不抢先 `holdLink`；
 * - 仅「未开判距 + 在前台 + 未命中抑制」时预热常驻连接，供手动车控秒发。
 */
export function shouldHoldLinkAfterPrepare(input: {
  proximityEnabled: boolean;
  foreground: boolean;
  suppressed: boolean;
}): boolean {
  if (input.suppressed) return false;
  if (input.proximityEnabled) return false;
  return input.foreground;
}
