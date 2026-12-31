import { USAGE_CLIENT_MESURA, USAGE_CLIENT_PERSONAL } from "@t3tools/contracts/usageAllocation";
import type { AllocationClient } from "@t3tools/shared/usageAllocation";
import { PlusIcon, Trash2Icon } from "lucide-react";
import { T, useGT } from "gt-react";
import { useState } from "react";

import type { UsageAllocationDecision } from "../../state/usageAllocation";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";

const BUILT_IN = new Set([USAGE_CLIENT_MESURA, USAGE_CLIENT_PERSONAL]);

/** The same name gives the same id on every machine, so two copies of a client are one client. */
export const clientId = (name: string) =>
  `client-${name
    .trim()
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "-")}`;

export function UsageClientsDialog({
  clients,
  onSave,
  onClose,
}: {
  readonly clients: readonly AllocationClient[];
  readonly onSave: (...decisions: readonly UsageAllocationDecision[]) => Promise<void>;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const [name, setName] = useState("");
  const add = () => {
    const trimmed = name.trim();
    if (trimmed === "") return;
    void onSave({ kind: "client", id: clientId(trimmed), name: trimmed });
    setName("");
  };
  return (
    <Dialog open onOpenChange={(open) => (open ? undefined : onClose())}>
      <DialogPopup>
        <DialogHeader>
          <DialogTitle>
            <T>Clients</T>
          </DialogTitle>
          <DialogDescription>
            <T>
              Give each project a client. A thread can have its own when a repository serves
              several.
            </T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="flex flex-col gap-4">
            <form
              className="flex items-center gap-2"
              onSubmit={(event) => {
                event.preventDefault();
                add();
              }}
            >
              <Input
                value={name}
                placeholder={gt`Client name`}
                aria-label={gt`Client name`}
                onChange={(event) => setName(event.target.value)}
              />
              <Button type="submit" disabled={name.trim() === ""}>
                <PlusIcon />
                <T context="verb, adds a client">Add</T>
              </Button>
            </form>
            <ul className="flex flex-col divide-y divide-border/50">
              {clients.map((client) => (
                <li
                  key={client.id}
                  className="flex min-h-10 items-center justify-between gap-3 text-sm text-foreground"
                >
                  <span className="min-w-0 truncate">{client.name}</span>
                  {BUILT_IN.has(client.id) ? null : (
                    <Button
                      size="icon-sm"
                      variant="ghost"
                      aria-label={gt`Remove ${{ client: client.name }}`}
                      onClick={() => void onSave({ kind: "client", id: client.id, name: null })}
                    >
                      <Trash2Icon />
                    </Button>
                  )}
                </li>
              ))}
            </ul>
          </div>
        </DialogPanel>
      </DialogPopup>
    </Dialog>
  );
}
