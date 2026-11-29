import { defineAttachmentSource } from "@getpaseo/plugin";
import { searchArtifactsAttachmentRpc } from "../shared/contracts";
import { messages } from "./messages";

export const ARTIFACTS_PANEL_ID = "artifacts";

export const artifactsAttachmentSource = defineAttachmentSource({
  id: "antigravity-artifacts",
  title: messages.message("artifacts.attachTitle"),
  icon: "FileStack",
  pickerTitle: messages.message("artifacts.attachPickerTitle"),
  searchPlaceholder: messages.message("artifacts.attachSearchPlaceholder"),
  search: searchArtifactsAttachmentRpc,
});
