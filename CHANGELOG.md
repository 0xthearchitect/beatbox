# Changelog

## 0.1.6 (2026-12-14)

Environments: networks, machines and Servers that start, stop, save and
get tested as one.

### Environments

- A new group in the sidebar, above Sandbox. An Environment is the parts
  you pick (networks, machines, Servers), and it knows which one stands on
  which.
- Start and Stop for the whole: each part in its order, a Server only once
  its machine answers. Before anything starts it checks the memory, and
  while it starts it shows that check and how long each part has taken.
- Stop asks each machine to shut down, as you would. One that doesn't
  within a minute gets Wait longer, Open the screen and Switch off now.
- When a part stops on its own, what stands on it stops too, and "What
  happened" says so, with Start again and Why it stopped.
- The Overview: memory, processor and disk in use, each part with what it
  is (its range, its system, its services), Start on a part that is off,
  and the latest points.
- Add a part: a new machine, a light PC or a Server, or one you already
  have. It says whether it still fits in memory.
- Points: save the whole Environment under one name (networks, machines as
  they are, and a copy of each Server's data), and go back to it later.
- Limits for the whole Environment: memory, processor and disk, with what
  is in use now. A start that would pass them says which machine to leave
  off.
- Tests: steps such as Open a service, Slow or Cut a cable, Block a port,
  Stop a name, Stop a service, Lower a memory, Fill a disk and Switch a
  part off, run in order. A test says what held, what it found first, and
  a fix, and puts back what it changed.
- Two ready to use: Small business (two PCs, a site and its data) and Site
  with a name. Each builds its network, its machine and its Server on a
  disk you pick, with a test to run.
- Moving a part to another network, or a Server to another machine or
  network, asks first and names the Environment it belongs to.
- The Environment has its own row and icon in the sidebar.

### Servers

- nginx serves Ubuntu's own welcome page until you put an index.html in
  the folder, so a site starts right after Prepare.
- Prepare with nothing left to install offers Start.
- A PostgreSQL copy works on a freshly prepared machine too.

### Everywhere

- Checkboxes and choices are BeatBox's own, the same on every page.
- Escape in a question asked over another window closes only the
  question.
- Small headings and field names are in plain sentence case.

## 0.1.5 (2026-12-03)

Programs for each machine, and Servers that keep each service in its lane: limits, a user of its own, copies of its data and Why when it fails.

### Machines

- Programs, a new page for each machine: what it has, and what BeatBox can
  add to it (tools, databases, web servers). It adds them even when the
  machine has no internet, by downloading and checking them on this
  computer first.

### Networks

- A fourth practice lab, One name, two answers: portal.local should lead
  the office to the intranet and a guest to the public site.
- Each router keeps its own memory of the conversations it lets through.
  An answer that comes back by another router is new there, and the
  firewall judges it as new, as a real one would. Networks with one router,
  or where answers come back the same way, work as before.
- A fifth practice lab, Ping works, SSH doesn't: answers that come back the
  wrong way. Its Check sends the packets, so it sees what the rules alone
  can't.
- A network made from a lab shows whole at once, instead of empty until
  something else changed.
- The remove button on a site or name rule shows when you point at it.

### Servers

- Prepare the machine installs what a service needs, on Debian and Ubuntu,
  and says what it could not find.
- Copies of a service's data: make one, put it back, and keep a copy of
  what it has now first. Copies stay on this computer.
- Why, for a service that runs but doesn't answer or stopped on its own:
  what was seen, in order, and what to do about it.
- Back from Freeze, a Server's services are running again without being
  listed first.
- A machine whose network port another program took while it was off gets
  a new one when it starts.
- Limits for each service: how much memory, processor and programs at
  once it may use. The machine keeps them, so one service that runs away
  can't starve the others. A machine that can't keep limits says so
  instead of starting the service without them.
- A running service shows what it uses now. One the machine stopped for
  using all its memory says so, with a button to give it twice as much.
- Each service runs as a user of its own, and can write only its own
  data folder. One service can't read or change another's data. A web
  application gets that folder as DATA_DIR; one that tries to write next
  to its code is told where it may write. PostgreSQL and nginx keep their
  usual users. Services made before keep running as they were until you
  update them.
- A service with a newer version says so at the top of its panel, with
  Update next to it.

## 0.1.4 (2026-11-24)

Networks, servers and the practice labs on Windows.

### Networks

- Networks, servers and the practice labs work on Windows too.

### Servers

- A Server whose machine is off or frozen no longer calls its services
  working, and its page says what is missing once. A frozen machine's
  services stay on the page, and Carry on brings them back without
  starting them again.

## 0.1.3 (2026-11-18)

Practice labs, save points that take the whole lab back, and fixes.

### Machines

- A machine that was running when the computer restarted, crashed or ran
  out of memory, with BeatBox closed, comes back off with its disk, and
  starts again. Before, it came back broken, and the only way out wiped
  its disk.

### Networks

- Practice labs. New network now starts with three labs where something is
  broken on purpose: Sales can't get the files, the guests see everything,
  and a name that goes nowhere. Check says when it is fixed, a hint helps
  when you are stuck, and Try again puts the lab back as it came.
- A network's save point can take its running machines with it. Going
  back puts the network and those machines back together, and says which
  machine did not come back and why.
- Changing a network's addresses also moves the name server its routers
  hand out, so machines keep finding names after they renew.

### Servers

- A server's name service answers again after BeatBox is closed and
  opened. Before, it could say it was running while nothing answered.

## 0.1.2 (2026-11-16)

Fixes.

### Machines

- A machine's pages no longer go blank while a long command runs inside
  it. They show what is known and catch up when the command ends.

### Servers

- A working website no longer shows a "Connection reset" error in its live
  log every few seconds.
- The server page shows times as `17:14`, like the machine pages, instead
  of `5:14:11 PM`.

## 0.1.1 (2026-11-13)

Fixes.

### Machines

- A long status message no longer pushes a machine's buttons onto a
  second row.
- A command that runs past its time limit and keeps going says "Still
  running", not that it failed. While a command runs, the page says which
  one.

### Networks

- The "Exposed servers" template uses English names when BeatBox is in
  English.
- The file picker no longer shows the top of the disk twice in its path.

### Servers

- A machine switched off and on, or gone back to a save point, while its
  server page was closed no longer leaves the services saying "Did not
  start". They say they stopped with their machine.
- A server page that has just opened no longer flashes "Off", "None" or a
  missing machine before it has checked.
- Configuration shows your kinds-of-service folder as `~/…` instead of
  your full home path.

## 0.1.0 (2026-11-05)

The first release.

### Machines

- Boot an operating system from an installer disc you already have, and
  install it on a disk of its own.
- Each machine runs in its own window, with hardware acceleration where
  the computer has it.
- Freeze a machine, take save points and go back to them, or throw it
  away.
- Machines can keep running after you close BeatBox, if you choose so in
  Settings.
- The disk you start from is never written to.

### Networks

- Routers, switches, VLANs and NAT, with full machines and light PCs and
  servers of a megabyte or two.
- A firewall with rules read top to bottom, between VLANs, groups,
  machines and the internet.
- Names and addresses for the network (DNS and DHCP), and IPv6.
- Every conversation, the way it went and what the firewall did to it, and
  captures per cable.
- Save a network to a file, or start one from a template.

### Servers

- A website, a site behind nginx, a PostgreSQL database, an email inbox and
  names for the network, run inside a machine.
- BeatBox checks what the machine needs first, and says what to install.
- Describe your own services.

### Everywhere

- Linux (`.deb`, `.rpm`, AppImage) and Windows 10 and 11.
- English and Portuguese.
