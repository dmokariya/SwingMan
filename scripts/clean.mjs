import { rmSync } from "fs";

rmSync(new URL("../dist", import.meta.url), { recursive: true, force: true });
