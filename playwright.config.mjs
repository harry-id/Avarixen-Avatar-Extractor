import { defineConfig } from "@playwright/test";

export default defineConfig({
    testDir: "./frontend/test",
    testMatch: /playwright\.verify\.mjs/,
    use: {
        baseURL: "http://127.0.0.1:4599",
        headless: true
    }
});
