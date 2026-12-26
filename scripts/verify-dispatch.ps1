# Manual development check. Creates actors and a paid READY order in the local API.
param([ValidateRange(1,65535)][int]$Port=3000)
$ErrorActionPreference = 'Stop'
$base = "http://127.0.0.1:$Port/api"
$actors = Invoke-RestMethod -Method Post -Uri "$base/eval/actors" -ContentType 'application/json' -Body '{"riders":2,"restaurants":1,"customers":1,"near":{"lat":28.61,"lng":77.21},"rider_capacity":2}'
$shop = $actors.restaurants[0]
$customer = $actors.customers[0]
$shopHeaders = @{ Authorization = "Bearer $($shop.token)" }
$pickup = (Invoke-RestMethod "$base/auth/me" -Headers $shopHeaders).profile
foreach ($i in 0,1) {
    $rider = $actors.riders[$i]
    $point = @{lat=([double]$pickup.latitude + 0.003 * $i); lng=[double]$pickup.longitude} | ConvertTo-Json -Compress
    $headers = @{Authorization="Bearer $($rider.token)"}
    Invoke-RestMethod "$base/riders/$($rider.id)/location" -Method Post -Headers $headers -ContentType 'application/json' -Body $point | Out-Null
}
$orderBody = @{
    restaurant_id=$shop.id
    items=@(@{name='Pizza';quantity=2;unit_price=25000})
    delivery_lat=28.62
    delivery_lng=77.22
} | ConvertTo-Json -Depth 5 -Compress
$headers = @{Authorization="Bearer $($customer.token)"; 'Idempotency-Key'=[guid]::NewGuid().ToString()}
$order = Invoke-RestMethod "$base/orders" -Method Post -Headers $headers -ContentType 'application/json' -Body $orderBody
$env:PORT = "$Port"
$env:ORDER_ID = $order.id
$env:CUSTOMER_TOKEN = $customer.token
$env:RESTAURANT_TOKEN = $shop.token
try {
    node --env-file=.env scripts/verify-payment.js
    if ($LASTEXITCODE -ne 0) { throw 'Payment verification failed' }
} finally {
    Remove-Item Env:CUSTOMER_TOKEN, Env:RESTAURANT_TOKEN, Env:ORDER_ID, Env:PORT -ErrorAction SilentlyContinue
}
$nearest = $actors.riders[0]
$auth = @{Authorization="Bearer $($nearest.token)"}
$deadline = [DateTime]::UtcNow.AddSeconds(20)
do {
    $offers = (Invoke-RestMethod "$base/riders/$($nearest.id)/offers" -Headers $auth).offers
    $match = @($offers | Where-Object { $_.order_id -eq $order.id })
    if ($match.Count -eq 1) { break }
    Start-Sleep -Milliseconds 250
} while ([DateTime]::UtcNow -lt $deadline)
if ($match.Count -ne 1) { throw 'Expected one matching pending offer within 20 seconds' }
$match | Format-List offer_id,order_id
$current = Invoke-RestMethod "$base/orders/$($order.id)" -Headers $headers
$current | Format-List id,status,payment_status,assigned_rider_id
(Invoke-RestMethod "$base/auth/me" -Headers $auth).profile | Format-List id,active_load,capacity
