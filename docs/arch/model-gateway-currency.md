# 模型网关金额展示约定

RCS 模型网关按人民币运营：金额原值以 `CNY` / `¥` 展示，比例固定为 1:1，不做汇率换算。该约定适用于模型网关概览、用量、预算和个人用量页，各入口保留原有显示精度。

## 配置与接口边界

1. 运营须将所用模型的 cost（含缓存等计费项）和预算统一按人民币数值配置；LiteLLM 自带的美元价格不会因修改展示单位而自动转换。
2. `RCS_MODEL_GATEWAY_DEFAULT_USER_BUDGET_USD`、`modelGatewayDefaultUserBudgetUsd` 以及 `maxBudgetUsd`、`spendUsd`、`totalSpendUsd` 沿用上游 USD 协议命名。RCS 原样提交预算和读取费用，不改字段名或传输数值；控制台按本约定展示人民币单位。
3. 例如模型 cost 按每百万 token 为 10 元配置时，对应每 token 数值为 `0.00001`；预算 100 元仍提交数值 `100`。LiteLLM 继续使用其名义 USD 记账单位，RCS 展示为 `¥100`。
4. 历史金额保留原值，不因本约定回填或折算。

## Trace 边界

Trace 的 `totalCost` 来自 `LANGFUSE_BASE_URL` 指向的观测服务（项目默认部署为 Peri-Fuse），并非模型网关用量接口。它保留现有美元展示契约，不适用模型网关的人民币运营约定；不得仅因共享格式化函数而改变其单位。
