import { iconDefinitions, fileNames, fileExtensions, folderNames, file, folder, rootFolder } from "material-icon-theme/dist/material-icons.json";
import { version } from "material-icon-theme/package.json";

type IconTheme = {
  iconDefinitions: Record<string, { iconPath: string }>;
  fileNames: Record<string, string>;
  fileExtensions: Record<string, string>;
  folderNames: Record<string, string>;
  file: string;
  folder: string;
  rootFolder: string;
};
const theme: IconTheme = { iconDefinitions, fileNames, fileExtensions, folderNames, file, folder, rootFolder };

/** The name and directory the code browser views show beside a file icon, from a repository-relative path. */
export const basename = (path: string) => path.split("/").at(-1) ?? path;
export const directoryName = (path: string) => (path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "");

/** The theme names every open folder icon after its closed one; EditorIcons.test.ts checks this against the installed theme. */
export function openFolderIcon(closed: string): string {
  return closed.replace(/(\.clone)?\.svg$/, "-open$1.svg");
}

export function EditorFileIcon(props: { path: string; directory?: boolean; expanded?: boolean; root?: boolean }) {
  const source = () => {
    const name = basename(props.path).toLowerCase();
    let key: string | undefined;
    if (props.root) key = theme.rootFolder;
    else if (props.directory) key = theme.folderNames[name] ?? theme.folder;
    else {
      key = theme.fileNames[name];
      const parts = name.split(".");
      for (let index = 1; !key && index < parts.length; index++) key = theme.fileExtensions[parts.slice(index).join(".")];
      key ??= theme.file;
    }
    const closed = theme.iconDefinitions[key]?.iconPath.split("/").at(-1);
    const file = closed && (props.root || props.directory) && props.expanded ? openFolderIcon(closed) : closed;
    return file ? `/assets/editor-icons-${version}/${encodeURIComponent(file)}` : undefined;
  };
  return <img class="editor-file-icon" draggable={false} src={source()} alt="" aria-hidden="true" width="16" height="16" />;
}
