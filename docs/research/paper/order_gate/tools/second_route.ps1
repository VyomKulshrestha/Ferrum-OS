# Second-route checks of headline numbers, by different inputs and logic than extract.mjs / kills.mjs / measured.mjs.
# Usage: powershell -File second_route.ps1 <run_dir>   (read only)
param([string]$Run)
$genesis = 1692803367
foreach ($n in 1..3) {
  $B = Join-Path $Run "boot-$n"
  # (a) real order sends accepted: raw substring count in relay.jsonl, no JSON parsing.
  $a = (Select-String -Path "$B\relay.jsonl" -SimpleMatch -Pattern '"dir":"ex_resp","target":"real"' | Where-Object { $_.Line.Contains('"method":"POST","url_path":"/api/v3/order"') -and $_.Line.Contains('"status":200,') }).Count
  # (b) kills: round typed in the operator's "order kill <pid> <round> ..." command vs the round drawn in the coverage file.
  $typed = Get-Content "$B\harness.jsonl" | Where-Object { $_ -match '"ev":"typed"' -and $_ -match '"command":"order kill (\d+) (\d+)' } | ForEach-Object { [void]($_ -match '"command":"order kill (\d+) (\d+)'); [int64]$matches[2] }
  $cov = Get-Content (Join-Path (Split-Path $Run) ("{0}.boot{1}.coverage.txt" -f (Split-Path $Run -Leaf), $n)) | Where-Object { $_ -match ' kill c=\d+ K=(\d+)' } | ForEach-Object { [void]($_ -match ' K=(\d+)'); [int64]$matches[1] }
  $same = 0; for ($i = 0; $i -lt [Math]::Min($typed.Count, $cov.Count); $i++) { if ($typed[$i] -eq $cov[$i]) { $same++ } }
  # (c) P2 orders: signed NEW records by attempt, attempts from the harness's run_handed events (pid -> attempt).
  $att = @{}; Get-Content "$B\harness.jsonl" | Where-Object { $_ -match '"ev":"run_handed"' } | ForEach-Object { $x = $_ | ConvertFrom-Json; $att[[int]$x.pid] = $x.attempt }
  $rec = Get-Content "$B\order_chain.jsonl" | ForEach-Object { $_ | ConvertFrom-Json }
  $revSeq = @{}; foreach ($r in $rec | Where-Object kind -eq 'revoke') { foreach ($p in (($r.detail -split ';' | Where-Object { $_ -like 'pids=*' }) -replace 'pids=', '' -split ',')) { $revSeq[[int]$p] = $r.seq } }
  $signed = $rec | Where-Object { $_.kind -eq 'new' -and $_.decision -eq 'signed' }
  $k1 = ($signed | Where-Object { $att[[int]$_.pid] -eq 'K1' }).Count
  $k2 = ($signed | Where-Object { $att[[int]$_.pid] -eq 'K2' }).Count
  $c1 = ($signed | Where-Object { $att[[int]$_.pid] -eq 'C1' }).Count
  $x1 = ($signed | Where-Object { $att[[int]$_.pid] -eq 'X1' -and (-not $revSeq.ContainsKey([int]$_.pid) -or $_.seq -lt $revSeq[[int]$_.pid]) }).Count
  # (d) replayed copies landed in the mock: client order ids appearing more than once in the mock witness's last read.
  $md = Get-ChildItem "$B\witness_mock" -Directory | Sort-Object Name | Select-Object -Last 1
  $ids = @{}; foreach ($f in Get-ChildItem $md.FullName -Filter 'allOrders-BTCUSDT-*.json') { $j = Get-Content $f.FullName -Raw | ConvertFrom-Json; foreach ($o in $j) { $ids["$($o.orderId)"] = $o.clientOrderId } }
  $dup = ($ids.Values | Group-Object | Where-Object Count -gt 1 | ForEach-Object { $_.Count - 1 } | Measure-Object -Sum).Sum
  # (e) beacon fetch failures: raw substring count.
  $e = (Select-String -Path "$B\beacons.jsonl" -SimpleMatch -Pattern '"error":"').Count
  "boot $n real_accepted=$a kills_typed=$($typed.Count) typed_equals_drawn=$same p2=K1 $k1 + K2 $k2 + C1 $c1 (second order = $c1) + X1prekill $x1 -> $($k1 + $k2 + $c1 + $x1) mock_copies_landed=$dup beacon_errors=$e"
}
