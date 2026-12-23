# 保留 hook 后缀参数和 MCP 元数据，只替换负责运行时下载的入口。
walk(
  if type == "object" and (.command? | type) == "string" then
    if (.command == "npx" or .command == "bunx") and (.args? | type) == "array" then
      (.args | map(test("^(npm:)?@peri-code/hindsight(@[^ ]+)?$")) | index(true)) as $package
      | if $package != null then
          .command = "/usr/local/bin/hindsight"
          | .args = .args[($package + 1):]
          | if .args[0] == "hindsight" then .args = .args[1:] else . end
        else . end
    else
      .command |= sub("^(npx|bunx) +(-y +)?(-p +)?(npm:)?@peri-code/hindsight(@[^ ]+)?( +hindsight)?(?= |$)"; "/usr/local/bin/hindsight")
    end
  else . end
)
