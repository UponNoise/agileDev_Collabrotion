# Sub-requirements and in-place requirement content

Status: requested by the owner on 2026-12-04 ("加上用于添加子需求的功能，子需求默认前缀采用父需求名，后缀用——连接，后缀名让用户自己写；用户也要有直接可以修改需求中“需求内容”的入口"). The owner chose to call child issues 子需求 throughout the Chinese interface and to edit the content in place. Built outside the hub as a fast interface iteration. Acceptance: AC60.

## Behavior

1. Child issues keep their model. The stored title is the suffix, and the display title is `<parent title>——<suffix>`. The Chinese interface calls them 子需求 and their parents 父需求 instead of 子单 and 父单. Status lines that count or plan them say 子需求 instead of 任务. English keeps "task".
2. "添加子需求" (New task) opens from a requirement's toolbar and from the header of its 子需求 section. The dialog shows the parent's title followed by —— as a fixed prefix, and the owner writes only the suffix, in any words, for example 导出按钮. Content and acceptance criteria stay optional. Lead and PM agents still name the tasks they create `[Type] Area: action -> outcome`, and a plan may keep the title of a task the owner named.
3. The 需求内容 section of a requirement or sub-requirement has an Edit button whenever the toolbar offers Edit. The button turns the section into a text box with Save and Cancel. Saving sends only the description through `issue_update`, so the service applies the same checks as the Edit dialog. A refused save keeps the draft and shows the reason. If the content changed while the owner was editing, the save is held back with a notice and the draft stays, so nobody's change is overwritten unseen.

## Non-goals

- A third level below sub-requirements.
- A per-child prefix other than the parent's title.
- Changes to the data model or the Edit dialog.

## Service change

The browser review on 2026-12-04 found that the service refused owner-written suffixes with `TITLE_FORMAT`. The owner asked to write the suffix themselves, so the title rule now applies only to titles written by lead and PM agents, and `plan_apply` accepts an existing task whose title it leaves unchanged.
