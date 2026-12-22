import { defineCommand } from "citty";
import { RollAccountError, getRollAccountService } from "../../auth/roll/service.ts";

export default defineCommand({
  meta: { description: "通过浏览器登录 Roll 统一账号" },
  args: {
    json: {
      type: "boolean",
      description: "JSON 格式输出结果",
      default: false,
    },
  },
  async run({ args }) {
    const service = getRollAccountService();
    const attempt = await service.beginLogin();
    const cancel = () => {
      service.cancelLogin(attempt.id);
    };
    process.once("SIGINT", cancel);

    try {
      if (attempt.browserOpened) {
        console.error("已在系统浏览器中打开 Roll 登录页，请完成授权。按 Ctrl+C 取消。");
      } else {
        console.error("未能自动打开系统浏览器，请手动复制以下链接完成登录：");
      }
      console.error(`登录链接: ${attempt.authorizeUrl}`);

      while (true) {
        const progress = service.loginStatus(attempt.id);
        if (progress.state !== "waiting" && progress.state !== "exchanging") {
          if (progress.state !== "succeeded" || !progress.user) {
            throw new RollAccountError(
              `login_${progress.state}`,
              progress.message ?? "Roll 账号登录未完成。",
            );
          }

          if (args.json) {
            console.log(
              JSON.stringify(
                {
                  signedIn: true,
                  issuer: service.getIssuer(),
                  user: progress.user,
                },
                null,
                2,
              ),
            );
          } else {
            const identity =
              progress.user.maskedPhone ?? progress.user.maskedEmail ?? progress.user.id;
            console.error(progress.message ?? "Roll 账号登录成功。");
            console.log(`${progress.user.displayName} (${identity})`);
          }
          return;
        }
        await new Promise<void>((resolve) => setTimeout(resolve, 200));
      }
    } finally {
      process.removeListener("SIGINT", cancel);
    }
  },
});
