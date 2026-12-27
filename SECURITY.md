# Security

If you find a way for a tool to get out of the sandbox, to reach something the person did not
allow, or for a downloaded tool to run without being asked about, please report it privately:
on GitHub, **Security** > **Report a vulnerability**. Please do not open a public issue.

What the sandbox is meant to do: a tool runs in a process of its own under the macOS sandbox,
and reaches files, sites and other programs only through permissions the person gives it while
it runs (`std/grant`). Nobody outside this project has reviewed it.
