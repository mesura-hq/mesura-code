import { createFileRoute } from "@tanstack/react-router";

import { BoardGuestPage } from "../components/board/BoardGuestPage";

export const Route = createFileRoute("/board")({
  component: BoardGuestPage,
});
