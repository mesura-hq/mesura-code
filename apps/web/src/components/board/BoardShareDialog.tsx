import { useAtomValue } from "@effect/atom-react";
import { selectPairingEndpoint } from "@t3tools/client-runtime/environment-access";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  BoardAccess,
  BoardParticipant,
  BoardShareInput,
  BoardView,
} from "@t3tools/contracts/board";
import { msg, T, useGT, useMessages } from "gt-react";
import { CheckIcon, CopyIcon } from "lucide-react";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useState } from "react";

import { useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import { useDeadlinePassed } from "~/hooks/useDeadline";
import { boardsOf } from "~/state/boardRpc";
import { desktopNetworkAccessStateAtom } from "~/state/desktopNetworkAccess";
import { usePreparedConnection } from "~/state/session";

import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { boardFailureText } from "./boardClient";
import { type BoardInviteUrl, boardInviteUrl } from "./boardInviteUrl";

const ACCESS_LABELS = {
  view: msg({ context: "what a guest of a drawing board may do" })`Only look`,
  annotate: msg("Look and add notes"),
  contribute: msg("Add notes and make versions"),
} as const;
const ACCESS_LEVELS = [
  "contribute",
  "annotate",
  "view",
] as const satisfies ReadonlyArray<BoardAccess>;

function AccessSelect({
  label,
  value,
  disabled,
  onChange,
}: {
  readonly label: string;
  readonly value: BoardAccess;
  readonly disabled: boolean;
  readonly onChange: (access: BoardAccess) => void;
}) {
  const messages = useMessages();
  const items = ACCESS_LEVELS.map((access) => ({
    value: access,
    label: messages(ACCESS_LABELS[access]),
  }));
  return (
    <Select
      items={items}
      value={value}
      disabled={disabled}
      onValueChange={(next) => next && onChange(next)}
    >
      <SelectTrigger size="sm" aria-label={label}>
        <SelectValue />
      </SelectTrigger>
      <SelectPopup>
        {items.map((item) => (
          <SelectItem key={item.value} value={item.value}>
            {item.label}
          </SelectItem>
        ))}
      </SelectPopup>
    </Select>
  );
}

/** The address others reach this server at. The desktop app itself connects over loopback. */
function useInviteBaseUrl(environmentId: EnvironmentId): string | null {
  const connection = usePreparedConnection(environmentId);
  const networkAccess = useAtomValue(desktopNetworkAccessStateAtom);
  const own = Option.getOrNull(connection)?.httpBaseUrl ?? null;
  if (own === null || !boardInviteUrl(own, "", "").localOnly) return own;
  const shared = AsyncResult.isSuccess(networkAccess)
    ? selectPairingEndpoint(networkAccess.value.advertisedEndpoints)
    : null;
  return shared?.httpBaseUrl ?? own;
}

export function BoardShareDialog({
  environmentId,
  view,
  canShare,
  onChanged,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly view: BoardView;
  /** This session may hand out access to this server. */
  readonly canShare: boolean;
  readonly onChanged: () => Promise<void>;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const baseUrl = useInviteBaseUrl(environmentId);
  const [access, setAccess] = useState<BoardAccess>("contribute");
  const [link, setLink] = useState<BoardInviteUrl | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const busy = sending || !canShare;
  const { copyToClipboard, isCopied } = useCopyToClipboard({
    target: {
      target: "board link",
      unavailableMessage: msg("Clipboard API is unavailable while copying the board link."),
      failureMessage: msg("Failed to copy the board link to the clipboard."),
    },
  });
  const share = async (input: BoardShareInput) => {
    setSending(true);
    setFailure(null);
    setLink(null);
    try {
      const { credential } = await boardsOf(environmentId).share(input);
      if (credential !== null && baseUrl !== null)
        setLink(boardInviteUrl(baseUrl, view.id, credential));
      await onChanged();
    } catch (error) {
      setFailure(boardFailureText(error, messages));
    }
    setSending(false);
  };
  const guests = view.participants.filter((participant) => participant.role === "guest");
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogPopup className="max-w-lg">
        <DialogHeader>
          <DialogTitle>{gt`Share “${{ title: view.title }}”`}</DialogTitle>
          <DialogDescription>
            <T>
              A guest sees this board and nothing else on this computer. Each link is for one
              person, works in one browser and lasts 30 days.
            </T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="flex flex-col gap-4">
            {canShare ? null : (
              <p className="text-sm">
                <T>
                  This device may not give others access. Share the board from the computer that
                  runs Mesura Code, or from a device paired with permission to manage access.
                </T>
              </p>
            )}
            <div className="flex flex-wrap items-center gap-2">
              <AccessSelect
                label={gt`What the new guest may do`}
                value={access}
                disabled={busy}
                onChange={setAccess}
              />
              <Button
                size="sm"
                disabled={busy || baseUrl === null}
                onClick={() => void share({ type: "invite", boardId: view.id, access })}
              >
                <T>Create link</T>
              </Button>
            </div>
            {link ? (
              <div className="flex flex-col gap-2">
                <div className="flex items-center gap-2">
                  <Input
                    readOnly
                    aria-label={gt`Board link`}
                    value={link.url}
                    onFocus={(event) => event.currentTarget.select()}
                  />
                  <Button size="sm" variant="outline" onClick={() => copyToClipboard(link.url)}>
                    {isCopied ? <CheckIcon /> : <CopyIcon />}
                    {isCopied ? gt`Copied` : gt({ context: "verb, copy the link" })`Copy`}
                  </Button>
                </div>
                <p className="text-muted-foreground text-xs">
                  {link.localOnly
                    ? gt`This address only opens on this computer. Open Mesura Code through its network address, then create the link there.`
                    : gt`Copy it now: it is not shown again. The other person needs to reach this address, over your private network or T3 Connect.`}
                </p>
              </div>
            ) : null}
            {failure ? (
              <p role="alert" className="text-destructive text-sm">
                {failure}
              </p>
            ) : null}
            {guests.length > 0 ? (
              <ul className="flex flex-col divide-y border-t">
                {guests.map((guest) => (
                  <GuestRow
                    key={guest.id}
                    guest={guest}
                    busy={busy}
                    onShare={(input) => void share({ ...input, boardId: view.id })}
                  />
                ))}
              </ul>
            ) : null}
          </div>
        </DialogPanel>
        <DialogFooter>
          <Button size="sm" onClick={onClose}>
            <T context="button that closes the dialog">Done</T>
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

function GuestRow({
  guest,
  busy,
  onShare,
}: {
  readonly guest: BoardParticipant;
  readonly busy: boolean;
  readonly onShare: (
    input:
      | { readonly type: "renew" | "revoke"; readonly participantId: BoardParticipant["id"] }
      | {
          readonly type: "set-access";
          readonly participantId: BoardParticipant["id"];
          readonly access: BoardAccess;
        },
  ) => void;
}) {
  const gt = useGT();
  const expired = useDeadlinePassed(
    guest.expiresAt === null ? Number.MAX_SAFE_INTEGER : Date.parse(guest.expiresAt),
  );
  const ended = expired || guest.status === "revoked";
  const name = guest.name ?? gt`Invitation not opened yet`;
  return (
    <li className="flex flex-wrap items-center gap-2 py-2.5">
      <div className="mr-auto min-w-0">
        <p className="truncate text-sm">{name}</p>
        {ended ? (
          <p className="text-muted-foreground text-xs">
            {expired ? gt`Link expired` : gt`Access removed`}
          </p>
        ) : null}
      </div>
      {ended ? null : (
        <AccessSelect
          label={gt`What ${{ name }} may do`}
          value={guest.access}
          disabled={busy}
          onChange={(access) => onShare({ type: "set-access", participantId: guest.id, access })}
        />
      )}
      <Button
        size="xs"
        variant="ghost"
        disabled={busy}
        onClick={() => onShare({ type: "renew", participantId: guest.id })}
      >
        <T>New link</T>
      </Button>
      {ended ? null : (
        <Button
          size="xs"
          variant="ghost-destructive"
          disabled={busy}
          onClick={() => onShare({ type: "revoke", participantId: guest.id })}
        >
          <T>Remove access</T>
        </Button>
      )}
    </li>
  );
}
