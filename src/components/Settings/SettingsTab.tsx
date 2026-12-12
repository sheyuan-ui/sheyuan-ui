import { useEffect, useMemo, useState } from "react";
import { styled } from "@mui/material/styles";
import { HUD } from "../../theme/theme";
import { useNotification } from "../../contexts/NotificationContext";
import type { DeviceOption } from "../TaskInfo/NewTaskForm";
import type { DeviceCodeEntry } from "../../deviceCodes";
import AsyncState from "../AsyncState/AsyncState";
import { USE_MOCK } from "../../api/client";
import { isApiRequestError } from "../../api/errors";
import { fetchDeviceCodes, useDevicesFeed } from "../../api/useDevices";
import { useRequest } from "../../api/useRequest";
import { registerDeviceCode, removeDeviceCode } from "../../api/deviceCodes";
import {
  createUser,
  deleteUser,
  fetchAudit,
  fetchUsers,
  updateUserStatus,
  type AuditRecord,
} from "../../api/users";

const MONO = '"Roboto Mono", "Consolas", monospace';

/** 设备码等同设备钥匙：默认只露首尾，管理员按需展开 */
const maskCode = (code: string) =>
  code.length <= 6 ? "••••••" : `${code.slice(0, 2)}••••${code.slice(-3)}`;

type AccountRole = "admin" | "operator" | "viewer";
type AccountStatus = "active" | "disabled";

interface Account {
  /** 真实模式为服务端 user_id；mock 模式沿用账号名 */
  key: string;
  username: string;
  role: AccountRole;
  status: AccountStatus;
}

interface AuditEntry {
  time: string;
  action: string;
  actor: string;
  role: string;
  target: string;
}

const INITIAL_ACCOUNTS: Account[] = [
  { key: "admin1", username: "admin1", role: "admin", status: "active" },
  { key: "operator1", username: "operator1", role: "operator", status: "active" },
  { key: "viewer1", username: "viewer1", role: "viewer", status: "disabled" },
];

const INITIAL_AUDIT: AuditEntry[] = [
  { time: "09:27:40.118", action: "job.dispatch", actor: "admin1", role: "admin", target: "T-20261123-018" },
  { time: "09:27:31.546", action: "device.offline", actor: "—（服务端判定）", role: "—", target: "edge-demo-02" },
  { time: "09:26:44.270", action: "auth.forbidden", actor: "c47ea0ab…", role: "viewer", target: "POST /api/jobs" },
  { time: "09:26:44.102", action: "auth.login", actor: "admin1", role: "admin", target: "—" },
  { time: "09:26:43.981", action: "device.register", actor: "—（设备）", role: "—", target: "edge-demo-02" },
];

const ROLE_OPTIONS: AccountRole[] = ["admin", "operator", "viewer"];

/** 待移除的设备码：mock 用设备号主键，真实模式以设备码为主键 */
interface PendingCode {
  id: string;
  code: string;
  remote: boolean;
}

const nowStamp = () => {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${String(
    d.getMilliseconds(),
  ).padStart(3, "0")}`;
};

/** 服务端审计时间是 UTC ISO；本地展示到秒，跨天也能看出日期 */
function auditStamp(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(
    d.getMinutes(),
  )}:${pad(d.getSeconds())}`;
}

/** 账号删除后审计里只剩 user_id，尽量从 detail 里取回当时的账号名 */
function detailUsername(entry: AuditRecord): string | null {
  if (entry.detail_json === null) return null;
  try {
    const detail = JSON.parse(entry.detail_json) as { username?: unknown };
    return typeof detail.username === "string" ? detail.username : null;
  } catch {
    return null;
  }
}

function shortId(id: string): string {
  return `${id.slice(0, 8)}…`;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** UUID 只留前 8 位；用户名、设备号等可读 ID 原样展示 */
function readableId(id: string): string {
  return UUID_PATTERN.test(id) ? shortId(id) : id;
}

const Panel = styled("section")(({ theme }) => ({
  display: "flex",
  flexDirection: "column",
  minWidth: 0,
  border: `1px solid ${theme.palette.divider}`,
  borderRadius: 8,
  backgroundColor: HUD.panel,
}));

const PanelHead = styled("div")({
  display: "flex",
  alignItems: "baseline",
  gap: 10,
  flexWrap: "wrap",
  padding: "13px 16px 0",
  fontSize: 12,
  fontWeight: 600,
  letterSpacing: 0.6,
  color: HUD.textDim,
});

const HeadHint = styled("span")({
  marginLeft: "auto",
  fontSize: 10.5,
  letterSpacing: 0.2,
  color: HUD.textDim,
  "@media (max-width: 900px)": { marginLeft: 0 },
});

const Body = styled("div")({
  display: "flex",
  flexDirection: "column",
  gap: 10,
  padding: "12px 16px 16px",
  minWidth: 0,
});

const BtnRow = styled("div")({
  display: "flex",
  gap: 6,
  flexWrap: "wrap",
  marginTop: 2,
});

const Btn = styled("button")<{ $primary?: boolean; $danger?: boolean }>(
  ({ $primary, $danger }) => ({
    height: 28,
    padding: "0 12px",
    borderRadius: 4,
    fontSize: 11.5,
    letterSpacing: 0.4,
    cursor: "pointer",
    border: `1px solid ${$danger ? "rgba(245, 73, 102, 0.55)" : $primary ? HUD.cyan : HUD.line}`,
    background: $danger
      ? "rgba(245, 73, 102, 0.10)"
      : $primary
        ? "rgba(63, 178, 255, 0.14)"
        : "transparent",
    color: $danger ? HUD.danger : $primary ? HUD.cyan : HUD.textDim,
    whiteSpace: "nowrap",
    transition: "background-color 140ms ease, color 140ms ease, border-color 140ms ease",
    "&:hover": {
      borderColor: $danger ? HUD.danger : HUD.lineStrong,
      color: $danger ? "#ffffff" : $primary ? HUD.cyan : HUD.text,
      backgroundColor: $danger
        ? "rgba(245, 73, 102, 0.24)"
        : $primary
          ? "rgba(63, 178, 255, 0.22)"
          : "rgba(255, 255, 255, 0.04)",
    },
    "&:disabled": { opacity: 0.4, cursor: "not-allowed" },
  }),
);

const TableWrap = styled("div")({
  minWidth: 0,
  overflowX: "auto",
});

const Table = styled("table")({
  width: "100%",
  borderCollapse: "collapse",
  fontSize: 12,
  "& th": {
    padding: "7px 8px",
    textAlign: "left",
    fontSize: 10.5,
    fontWeight: 500,
    letterSpacing: 0.4,
    color: HUD.textDim,
    borderBottom: `1px solid ${HUD.line}`,
    whiteSpace: "nowrap",
  },
  "& td": {
    padding: "8px",
    color: HUD.text,
    borderBottom: `1px solid ${HUD.lineSoft}`,
    whiteSpace: "nowrap",
  },
  "& tbody tr:last-of-type td": { borderBottom: "none" },
  "& .mono": { fontFamily: MONO, fontSize: 11.5, fontVariantNumeric: "tabular-nums" },
  "& .dim": { color: HUD.textDim },
});

const AccountTr = styled("tr")<{ $active: boolean }>(({ $active }) => ({
  cursor: "pointer",
  "& td": $active
    ? {
        backgroundColor: "rgba(63, 178, 255, 0.06)",
      }
    : {},
  "& td:first-of-type": $active ? { boxShadow: `inset 2px 0 0 ${HUD.cyan}` } : {},
  "&:hover td": { backgroundColor: "rgba(63, 178, 255, 0.09)" },
}));

const StatusTag = styled("span")<{ $on: boolean }>(({ $on }) => ({
  display: "inline-flex",
  alignItems: "center",
  height: 18,
  padding: "0 7px",
  borderRadius: 5,
  border: `1px solid ${$on ? HUD.ok : HUD.textDim}40`,
  backgroundColor: $on ? `${HUD.ok}0f` : "rgba(126, 162, 205, 0.08)",
  color: $on ? HUD.ok : HUD.textDim,
  fontSize: 10,
  letterSpacing: 0.3,
}));

const AddForm = styled("div")({
  display: "flex",
  alignItems: "center",
  gap: 6,
  flexWrap: "wrap",
});

const SmallInput = styled("input")({
  width: 124,
  height: 28,
  boxSizing: "border-box",
  padding: "0 8px",
  borderRadius: 4,
  border: `1px solid ${HUD.line}`,
  background: "rgba(4, 9, 15, 0.8)",
  color: HUD.text,
  fontSize: 12,
  outline: "none",
  "&:focus": { borderColor: HUD.lineStrong },
});

const SmallSelect = styled("select")({
  height: 28,
  boxSizing: "border-box",
  padding: "0 6px",
  borderRadius: 4,
  border: `1px solid ${HUD.line}`,
  background: "rgba(4, 9, 15, 0.8)",
  color: HUD.text,
  fontSize: 11.5,
  outline: "none",
  colorScheme: "dark",
  "&:focus": { borderColor: HUD.lineStrong },
});

const HintText = styled("div")({
  fontSize: 10.5,
  lineHeight: 1.7,
  letterSpacing: 0.2,
  color: HUD.textDim,
});

const CodeError = styled("span")({
  fontSize: 11,
  color: HUD.danger,
});

const EmptyRow = styled("div")({
  padding: "12px 0",
  fontSize: 11,
  color: HUD.textDim,
});

/** 删除账号的二次确认弹层 */
const Overlay = styled("div")({
  position: "fixed",
  inset: 0,
  zIndex: 1400,
  display: "flex",
  alignItems: "center",
  justifyContent: "center",
  padding: 20,
  backgroundColor: "rgba(2, 6, 12, 0.78)",
});

const Dialog = styled("div")({
  display: "flex",
  flexDirection: "column",
  gap: 12,
  width: "min(380px, 100%)",
  padding: "18px 20px 16px",
  border: `1px solid ${HUD.line}`,
  borderRadius: 8,
  backgroundColor: HUD.panel,
  boxShadow: "0 24px 60px rgba(0, 0, 0, 0.6)",
});

const DialogTitle = styled("h3")({
  margin: 0,
  fontSize: 14,
  fontWeight: 600,
  letterSpacing: 0.4,
  color: HUD.text,
});

const DialogText = styled("p")({
  margin: 0,
  fontSize: 12,
  lineHeight: 1.8,
  color: HUD.textDim,
  "& b": { color: HUD.text, fontWeight: 500 },
});

const DialogActions = styled("div")({
  display: "flex",
  justifyContent: "flex-end",
  gap: 8,
  marginTop: 4,
});

export default function SettingsTab({
  codes,
  devices,
  onAddCode,
  onRemoveCode,
}: {
  codes: DeviceCodeEntry[];
  devices: DeviceOption[];
  onAddCode: (code: string) => { ok: true; id: string } | { ok: false; message: string };
  onRemoveCode: (id: string) => void;
}) {
  const { notify } = useNotification();
  /** mock 模式（无后端演示）仍用内存账号与审计；真实模式全部走管理服务 */
  const [mockAccounts, setMockAccounts] = useState<Account[]>(INITIAL_ACCOUNTS);
  const [mockAudit, setMockAudit] = useState<AuditEntry[]>(INITIAL_AUDIT);
  const [selectedAccount, setSelectedAccount] = useState<string | null>(
    INITIAL_ACCOUNTS[0]?.key ?? null,
  );
  const [adding, setAdding] = useState(false);
  const [newName, setNewName] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [newRole, setNewRole] = useState<AccountRole>("operator");
  const [pendingDelete, setPendingDelete] = useState<Account | null>(null);
  const [accountBusy, setAccountBusy] = useState(false);
  const [newCode, setNewCode] = useState("");
  const [newCodeDevice, setNewCodeDevice] = useState("");
  const [codeError, setCodeError] = useState("");
  const [codeBusy, setCodeBusy] = useState(false);
  const [pendingCode, setPendingCode] = useState<PendingCode | null>(null);
  const [revealedCodes, setRevealedCodes] = useState<Set<string>>(new Set());
  const [roleFilter, setRoleFilter] = useState("全部角色");
  const [actionFilter, setActionFilter] = useState("全部动作");

  const usersRequest = useRequest(fetchUsers, { enabled: !USE_MOCK });
  const auditRequest = useRequest((signal) => fetchAudit(100, signal), { enabled: !USE_MOCK });

  const realAccounts = useMemo<Account[]>(
    () =>
      (usersRequest.data ?? []).map((user) => ({
        key: user.user_id,
        username: user.username,
        role: user.role,
        status: user.status,
      })),
    [usersRequest.data],
  );
  const accounts = USE_MOCK ? mockAccounts : realAccounts;

  const realAudit = useMemo<AuditEntry[]>(() => {
    const names = new Map((usersRequest.data ?? []).map((user) => [user.user_id, user.username]));
    const label = (id: string | null, entry: AuditRecord) =>
      id === null ? "—" : names.get(id) ?? detailUsername(entry) ?? readableId(id);
    return (auditRequest.data ?? []).map((entry) => ({
      time: auditStamp(entry.created_at),
      action: entry.action,
      actor: entry.actor_id === null ? "—" : names.get(entry.actor_id) ?? readableId(entry.actor_id),
      role: entry.actor_role ?? "—",
      target: label(entry.target_id, entry),
    }));
  }, [auditRequest.data, usersRequest.data]);
  const audit = USE_MOCK ? mockAudit : realAudit;

  const reloadAccounts = () => {
    usersRequest.reload();
    auditRequest.reload();
  };

  // 选中项按 key 匹配；账号被删后自动回落到第一行
  const selected = accounts.find((a) => a.key === selectedAccount) ?? accounts[0] ?? null;
  const actionOptions = useMemo(
    () => Array.from(new Set(audit.map((a) => a.action))),
    [audit],
  );
  const filteredAudit = audit.filter(
    (a) =>
      (roleFilter === "全部角色" || a.role === roleFilter) &&
      (actionFilter === "全部动作" || a.action === actionFilter),
  );

  /** 真实模式：设备码库来自管理服务，登记与移除直接写服务端 */
  const feed = useDevicesFeed(!USE_MOCK);
  const codesRequest = useRequest(fetchDeviceCodes, { enabled: !USE_MOCK });
  const remoteCodes = codesRequest.data;
  const reloadRemoteCodes = codesRequest.reload;

  const toggleSelected = async () => {
    if (!selected) return;
    const nextStatus: AccountStatus = selected.status === "active" ? "disabled" : "active";

    if (!USE_MOCK) {
      setAccountBusy(true);
      try {
        await updateUserStatus(selected.key, nextStatus);
        notify(`${selected.username} 已${nextStatus === "active" ? "启用" : "停用"}`, "success");
        reloadAccounts();
      } catch (error) {
        notify(isApiRequestError(error) ? error.message : "操作失败，请稍后重试", "error");
      } finally {
        setAccountBusy(false);
      }
      return;
    }

    const activeAdmins = accounts.filter(
      (a) => a.role === "admin" && a.status === "active",
    ).length;
    if (selected.status === "active" && selected.role === "admin" && activeAdmins <= 1) {
      notify("至少保留一个启用中的管理员账号", "error");
      return;
    }
    setMockAccounts((prev) =>
      prev.map((a) => (a.key === selected.key ? { ...a, status: nextStatus } : a)),
    );
    notify(`${selected.username} 已${nextStatus === "active" ? "启用" : "停用"}`, "success");
  };

  /** 点删除先弹二次确认，确认后才真正移除 */
  const requestDelete = () => {
    if (!selected) return;
    if (USE_MOCK) {
      const activeAdmins = accounts.filter(
        (a) => a.role === "admin" && a.status === "active",
      ).length;
      if (selected.role === "admin" && activeAdmins <= 1) {
        notify("至少保留一个启用中的管理员账号", "error");
        return;
      }
    }
    setPendingDelete(selected);
  };

  const confirmDelete = async () => {
    if (!pendingDelete) return;
    const target = pendingDelete;

    if (!USE_MOCK) {
      setPendingDelete(null);
      setAccountBusy(true);
      try {
        await deleteUser(target.key);
        notify(`已删除账号 ${target.username}`, "success");
        reloadAccounts();
      } catch (error) {
        notify(
          isApiRequestError(error) ? `删除失败：${error.message}` : "删除失败，请稍后重试",
          "error",
        );
      } finally {
        setAccountBusy(false);
      }
      return;
    }

    const rest = mockAccounts.filter((a) => a.key !== target.key);
    setMockAccounts(rest);
    setMockAudit((prev) =>
      [
        {
          time: nowStamp(),
          action: "user.delete",
          actor: "admin",
          role: "admin",
          target: target.username,
        },
        ...prev,
      ].slice(0, 5),
    );
    setPendingDelete(null);
    notify(`已删除账号 ${target.username}`, "success");
  };

  useEffect(() => {
    if (!pendingDelete && !pendingCode) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setPendingDelete(null);
        setPendingCode(null);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [pendingDelete, pendingCode]);

  /** 登记设备码：校验格式后写入设备码库，配对页扫到该码才放行 */
  const submitCode = async () => {
    const value = newCode.trim().toUpperCase();
    if (!/^[A-Z0-9][A-Z0-9-]{5,}$/.test(value)) {
      setCodeError("设备码至少 6 位，仅限字母、数字与连字符");
      return;
    }
    if (!USE_MOCK) {
      setCodeBusy(true);
      try {
        const created = await registerDeviceCode(value, newCodeDevice || null);
        setNewCode("");
        setNewCodeDevice("");
        setCodeError("");
        notify(
          `已登记 ${created.code}${created.device_id ? `（${created.device_id}）` : ""}`,
          "success",
        );
        reloadRemoteCodes();
        auditRequest.reload();
        void feed.reload();
      } catch (error) {
        setCodeError(isApiRequestError(error) ? error.message : "登记失败，请稍后重试");
      } finally {
        setCodeBusy(false);
      }
      return;
    }
    const result = onAddCode(value);
    if (!result.ok) {
      setCodeError(result.message);
      return;
    }
    setMockAudit((prev) =>
      [
        {
          time: nowStamp(),
          action: "device.code.add",
          actor: "admin",
          role: "admin",
          target: `${result.id} · ${value}`,
        },
        ...prev,
      ].slice(0, 5),
    );
    setNewCode("");
    setCodeError("");
    notify(`已登记 ${result.id}（${value}），配对时将按此设备码校验`, "success");
  };

  /** 设备码默认掩码，管理员按需展开 */
  const toggleCode = (code: string) =>
    setRevealedCodes((prev) => {
      const next = new Set(prev);
      if (next.has(code)) next.delete(code);
      else next.add(code);
      return next;
    });

  const confirmRemoveCode = async () => {
    if (!pendingCode) return;
    const target = pendingCode;
    setPendingCode(null);
    if (target.remote) {
      try {
        await removeDeviceCode(target.code);
        notify(`已移除设备码 ${target.code}，绑定设备已断开配对`, "info");
        reloadRemoteCodes();
        auditRequest.reload();
        void feed.reload();
      } catch (error) {
        notify(
          isApiRequestError(error) ? `移除失败：${error.message}` : "移除失败，请稍后重试",
          "error",
        );
      }
      return;
    }
    onRemoveCode(target.id);
    setMockAudit((prev) =>
      [
        {
          time: nowStamp(),
          action: "device.code.remove",
          actor: "admin",
          role: "admin",
          target: `${target.id} · ${target.code}`,
        },
        ...prev,
      ].slice(0, 5),
    );
    notify(`已移除 ${target.id} 的设备码，配对校验将不再通过`, "info");
  };

  const createAccount = async () => {
    const name = newName.trim();
    if (!name) {
      notify("请输入账号", "error");
      return;
    }
    if (accounts.some((a) => a.username.toLowerCase() === name.toLowerCase())) {
      notify("账号已存在", "error");
      return;
    }
    if (newPassword.length < 8) {
      notify("初始密码至少 8 位", "error");
      return;
    }

    if (!USE_MOCK) {
      setAccountBusy(true);
      try {
        const created = await createUser({
          username: name,
          role: newRole,
          password: newPassword,
        });
        setAdding(false);
        setNewName("");
        setNewPassword("");
        setNewRole("operator");
        setSelectedAccount(created.user_id);
        reloadAccounts();
        notify(`已创建账号 ${created.username}（${created.role}），可用该密码登录`, "success");
      } catch (error) {
        notify(isApiRequestError(error) ? error.message : "创建失败，请稍后重试", "error");
      } finally {
        setAccountBusy(false);
      }
      return;
    }

    setMockAccounts((prev) => [
      ...prev,
      { key: name, username: name, role: newRole, status: "active" },
    ]);
    setMockAudit((prev) =>
      [
        { time: nowStamp(), action: "user.create", actor: "admin", role: "admin", target: name },
        ...prev,
      ].slice(0, 5),
    );
    setSelectedAccount(name);
    setAdding(false);
    setNewName("");
    setNewPassword("");
    setNewRole("operator");
    notify(`已创建账号 ${name}（${newRole}），可用该密码登录`, "success");
  };

  const accountTable = (
    <TableWrap>
      <Table>
        <thead>
          <tr>
            <th>账号</th>
            <th>角色</th>
            <th>状态</th>
          </tr>
        </thead>
        <tbody>
          {accounts.map((account) => (
            <AccountTr
              key={account.key}
              $active={account.key === selected?.key}
              onClick={() => setSelectedAccount(account.key)}
            >
              <td>{account.username}</td>
              <td className="dim">{account.role}</td>
              <td>
                <StatusTag $on={account.status === "active"}>
                  {account.status === "active" ? "启用" : "停用"}
                </StatusTag>
              </td>
            </AccountTr>
          ))}
        </tbody>
      </Table>
    </TableWrap>
  );

  return (
    <>
      <Panel>
        <PanelHead>
          账号
          <HeadHint>由管理员开设与停用，不开放注册</HeadHint>
        </PanelHead>
          <Body>
            {USE_MOCK ? (
              accountTable
            ) : (
              <AsyncState
                loading={usersRequest.loading}
                error={usersRequest.error}
                onRetry={usersRequest.reload}
                empty={accounts.length === 0}
                emptyText="暂无账号"
                loadingText="正在读取账号"
              >
                {accountTable}
              </AsyncState>
            )}

            {adding ? (
              <AddForm>
                <SmallInput
                  autoFocus
                  value={newName}
                  placeholder="新账号"
                  aria-label="新账号用户名"
                  onChange={(e) => setNewName(e.target.value)}
                />
                <SmallInput
                  type="password"
                  value={newPassword}
                  placeholder="初始密码（≥8 位）"
                  aria-label="新账号初始密码"
                  autoComplete="new-password"
                  onChange={(e) => setNewPassword(e.target.value)}
                />
                <SmallSelect
                  value={newRole}
                  aria-label="新账号角色"
                  onChange={(e) => setNewRole(e.target.value as AccountRole)}
                >
                  {ROLE_OPTIONS.map((role) => (
                    <option key={role} value={role}>
                      {role}
                    </option>
                  ))}
                </SmallSelect>
                <Btn
                  type="button"
                  $primary
                  disabled={accountBusy}
                  onClick={() => void createAccount()}
                >
                  {accountBusy ? "创建中…" : "创建"}
                </Btn>
                <Btn
                  type="button"
                  onClick={() => {
                    setAdding(false);
                    setNewName("");
                    setNewPassword("");
                  }}
                >
                  取消
                </Btn>
              </AddForm>
            ) : (
              <BtnRow>
                <Btn
                  type="button"
                  $primary
                  disabled={accountBusy}
                  onClick={() => setAdding(true)}
                >
                  新建账号
                </Btn>
                <Btn
                  type="button"
                  disabled={!selected || accountBusy}
                  onClick={() => void toggleSelected()}
                >
                  {selected && selected.status === "active" ? "停用" : "启用"}
                </Btn>
                <Btn
                  type="button"
                  $danger
                  disabled={!selected || accountBusy}
                  onClick={requestDelete}
                >
                  删除
                </Btn>
              </BtnRow>
            )}
            <HintText>
              新建账号时设置初始密码（至少 8 位），创建后即可用该密码登录；密码不在列表中回显。
            </HintText>
          </Body>
        </Panel>

      <Panel style={{ marginTop: 12 }}>
        <PanelHead>
          设备码库
          <HeadHint>
            {USE_MOCK
              ? "配对时按库内设备码校验，未登记不建立连接"
              : "登记后扫到该码即可配对 · 移除会断开已绑定设备"}
          </HeadHint>
        </PanelHead>
        <Body>
          <AddForm>
            <SmallInput
              value={newCode}
              maxLength={20}
              placeholder="设备码，如 SYH-7K3M"
              aria-label="新增设备码"
              style={{
                width: 220,
                fontFamily: MONO,
                letterSpacing: 1,
                textTransform: "uppercase",
              }}
              onChange={(e) => {
                setNewCode(e.target.value);
                setCodeError("");
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter") void submitCode();
              }}
            />
            {!USE_MOCK && (
              <SmallSelect
                value={newCodeDevice}
                aria-label="绑定设备"
                onChange={(e) => setNewCodeDevice(e.target.value)}
              >
                <option value="">不绑定（扫码时绑定）</option>
                {(feed.devices ?? []).map((item) => (
                  <option key={item.device_id} value={item.device_id}>
                    {item.alias ?? item.device_id}
                  </option>
                ))}
              </SmallSelect>
            )}
            <Btn type="button" $primary onClick={() => void submitCode()} disabled={codeBusy}>
              {codeBusy ? "登记中…" : "登记设备码"}
            </Btn>
            {codeError && <CodeError>{codeError}</CodeError>}
          </AddForm>

          {USE_MOCK ? (
            <>
              <TableWrap>
                <Table>
                  <thead>
                    <tr>
                      <th>设备号</th>
                      <th>设备码</th>
                      <th>配对</th>
                      <th>操作</th>
                    </tr>
                  </thead>
                  <tbody>
                    {codes.map((entry) => {
                      const linked = Boolean(devices.find((d) => d.id === entry.id)?.paired);
                      return (
                        <tr key={entry.id}>
                          <td>{entry.id}</td>
                          <td className="mono">{entry.code}</td>
                          <td>
                            <StatusTag $on={linked}>{linked ? "已配对" : "未配对"}</StatusTag>
                          </td>
                          <td>
                            <Btn
                              type="button"
                              $danger
                              style={{ height: 22, padding: "0 8px", fontSize: 10.5 }}
                              onClick={() =>
                                setPendingCode({ id: entry.id, code: entry.code, remote: false })
                              }
                            >
                              移除
                            </Btn>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </Table>
              </TableWrap>
              {codes.length === 0 && <EmptyRow>设备码库为空，设备配对将无法通过校验</EmptyRow>}
              <HintText>
                设备上电后把设备码上报给服务端；登记进库后，设备带码注册即自动配对上线。移除会断开该设备的配对。
              </HintText>
            </>
          ) : (
            <>
              <AsyncState
                loading={codesRequest.loading}
                error={codesRequest.error}
                onRetry={codesRequest.reload}
                empty={(remoteCodes ?? []).length === 0}
                emptyText="设备码库为空，设备配对将无法通过校验"
                loadingText="正在读取设备码库"
              >
                <TableWrap>
                  <Table>
                    <thead>
                      <tr>
                        <th>设备号</th>
                        <th>设备码</th>
                        <th>配对</th>
                        <th>操作</th>
                      </tr>
                    </thead>
                    <tbody>
                      {(remoteCodes ?? []).map((entry) => {
                        const linked = entry.pair_status === "paired";
                        return (
                          <tr key={entry.code}>
                            <td>
                              {entry.device_id ?? <span className="dim">—</span>}
                            </td>
                            <td className="mono">
                              {revealedCodes.has(entry.code)
                                ? entry.code
                                : maskCode(entry.code)}
                              <button
                                type="button"
                                onClick={() => toggleCode(entry.code)}
                                style={{
                                  marginLeft: 8,
                                  border: "none",
                                  background: "transparent",
                                  color: HUD.cyan,
                                  fontSize: 10.5,
                                  cursor: "pointer",
                                  padding: 0,
                                }}
                              >
                                {revealedCodes.has(entry.code) ? "隐藏" : "显示"}
                              </button>
                            </td>
                            <td>
                              <StatusTag $on={linked}>{linked ? "已配对" : "未配对"}</StatusTag>
                            </td>
                            <td>
                              <Btn
                                type="button"
                                $danger
                                style={{ height: 22, padding: "0 8px", fontSize: 10.5 }}
                                onClick={() =>
                                  setPendingCode({
                                    id: entry.device_id ?? "未绑定",
                                    code: entry.code,
                                    remote: true,
                                  })
                                }
                              >
                                移除
                              </Btn>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </Table>
                </TableWrap>
              </AsyncState>
              <HintText>
                设备码是设备身份证，一台一个，等同设备的钥匙：设备带码注册时校验，命中本库才允许上线并自动配对。设备码仅管理员可见；移除会断开该设备并立即失效。
              </HintText>
            </>
          )}
        </Body>
      </Panel>

      <Panel style={{ marginTop: 12 }}>
        <PanelHead>
          审计流水（最新 5 条）
          <HeadHint>
            <SmallSelect
              value={roleFilter}
              aria-label="按角色筛选审计"
              style={{ marginRight: 6 }}
              onChange={(e) => setRoleFilter(e.target.value)}
            >
              <option value="全部角色">全部角色</option>
              {ROLE_OPTIONS.map((role) => (
                <option key={role} value={role}>
                  {role}
                </option>
              ))}
            </SmallSelect>
            <SmallSelect
              value={actionFilter}
              aria-label="按动作筛选审计"
              onChange={(e) => setActionFilter(e.target.value)}
            >
              <option value="全部动作">全部动作</option>
              {actionOptions.map((action) => (
                <option key={action} value={action}>
                  {action}
                </option>
              ))}
            </SmallSelect>
          </HeadHint>
        </PanelHead>
        <Body>
          <AsyncState
            loading={!USE_MOCK && auditRequest.loading}
            error={USE_MOCK ? null : auditRequest.error}
            onRetry={auditRequest.reload}
            empty={filteredAudit.length === 0}
            emptyText="没有符合条件的审计记录"
            loadingText="正在读取审计流水"
          >
            <TableWrap>
              <Table>
                <thead>
                  <tr>
                    <th>时间</th>
                    <th>动作</th>
                    <th>操作者 / 角色</th>
                    <th>目标</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredAudit.slice(0, 5).map((entry, index) => (
                    <tr key={`${entry.time}-${entry.action}-${index}`}>
                      <td className="mono">{entry.time}</td>
                      <td>{entry.action}</td>
                      <td>
                        {entry.actor} / <span className="dim">{entry.role}</span>
                      </td>
                      <td className="mono">{entry.target}</td>
                    </tr>
                  ))}
                </tbody>
              </Table>
            </TableWrap>
          </AsyncState>
          <HintText>
            失败场景按 401/403/409/410/502 记录；停用账号的登录会被拒绝并写入审计。
          </HintText>
        </Body>
      </Panel>

      {pendingDelete && (
        <Overlay onClick={() => setPendingDelete(null)} role="presentation">
          <Dialog
            role="alertdialog"
            aria-modal="true"
            aria-label="确认删除账号"
            onClick={(e) => e.stopPropagation()}
          >
            <DialogTitle>删除账号</DialogTitle>
            <DialogText>
              确定删除账号 <b>{pendingDelete.username}</b>（{pendingDelete.role}）？
              删除后该账号将从列表移除，操作会写入审计流水。
            </DialogText>
            <DialogActions>
              <Btn type="button" onClick={() => setPendingDelete(null)}>
                取消
              </Btn>
              <Btn type="button" $danger onClick={confirmDelete}>
                确认删除
              </Btn>
            </DialogActions>
          </Dialog>
        </Overlay>
      )}

      {pendingCode && (
        <Overlay onClick={() => setPendingCode(null)} role="presentation">
          <Dialog
            role="alertdialog"
            aria-modal="true"
            aria-label="确认移除设备码"
            onClick={(e) => e.stopPropagation()}
          >
            <DialogTitle>移除设备码</DialogTitle>
            <DialogText>
              确定移除 <b>{pendingCode.id}</b> 的设备码 <b>{pendingCode.code}</b>？
              移除后该设备配对将无法通过校验，已建立的连接会被断开，操作会写入审计流水。
            </DialogText>
            <DialogActions>
              <Btn type="button" onClick={() => setPendingCode(null)}>
                取消
              </Btn>
              <Btn type="button" $danger onClick={confirmRemoveCode}>
                确认移除
              </Btn>
            </DialogActions>
          </Dialog>
        </Overlay>
      )}
    </>
  );
}